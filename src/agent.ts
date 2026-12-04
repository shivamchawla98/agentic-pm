import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { TaskStore } from './store';
import { Task, newId, AgentId } from './schema';
import { blockers } from './graph';
import { claudeBin, claudeModel, run } from './proc';
import { terminalEnv } from './childEnv';
import { writeAgentFiles, claudeCommand, contextualPrompt, buildPrompt, feedbackPrompt, shq } from './context';
import { headCommit } from './evidence';
import { RunningMcp } from './mcpServer';
import { ADAPTERS, AdapterInfo, claudeArgs, codexArgs, parseClaudeLine, parseCodexLine, findBin, describeEvent, CODEX_TOKEN_ENV, AgentEvent } from './agents';
import { startAcp, PermissionRequest } from './acp';
import { RunTracker, startLineAgent, StartedProcess } from './runner';
import { provision, DEFAULT_ENV, gitCommonDir, EnvConfig } from './env';
import { otelEnv, remainingBudget, taskSpend, PriceTable, Quota, fmtUsd } from './cost';

/** The extension's MCP server, set at activation. Agents report through it. */
let mcp: RunningMcp | undefined;
export function setMcp(m: RunningMcp | undefined) { mcp = m; }
export function getMcp() { return mcp; }

const cfg = () => vscode.workspace.getConfiguration('agenticPm');

export interface LaunchOptions {
  /** Directory the agent works in: workspace root, or an isolated worktree. */
  cwd: string;
  /** Extra instruction appended to the prompt (e.g. worktree rules). */
  extra?: string;
  preserveFocus?: boolean;
  /** Continue this agent session (Request changes) instead of starting a new one. */
  resume?: string;
  /** Review feedback to send instead of the default task prompt. */
  feedback?: string;
  /** Override the task's agent for this run. */
  agent?: AdapterInfo['id'];
}

// ---------- live runs ----------

interface LiveRun { taskId: string; runId: string; tracker: RunTracker; stop(): void; terminal?: vscode.Terminal; }
const live = new Map<string, LiveRun>();
let lastQuota: Quota | undefined;
const quotaEmitter = new vscode.EventEmitter<Quota>();
export const onQuota = quotaEmitter.event;
export function latestQuota() { return lastQuota; }

export function liveRunFor(taskId: string): LiveRun | undefined {
  return [...live.values()].find(l => l.taskId === taskId);
}

/** Claude Code telemetry for a run (terminal or headless), routed to its tracker. */
export async function applyOtel(store: TaskStore, taskId: string, runId: string, costUsd: number, tokens: object) {
  const l = live.get(runId);
  const tracker = l?.tracker ?? (store.ledger && store.root ? newTracker(store, taskId, runId, 'claude') : undefined);
  await tracker?.otel(costUsd, tokens);
}

function newTracker(store: TaskStore, taskId: string, runId: string, agent: AdapterInfo['id'], model?: string, onBudget?: (s: number, m: number) => void): RunTracker {
  return new RunTracker({
    ledger: store.ledger!, root: store.root!.fsPath, taskId, runId, agent, model,
    prices: cfg().get<PriceTable>('prices') ?? {},
    onBudget,
    onQuota: q => { lastQuota = q; quotaEmitter.fire(q); },
  });
}

/** Stops a task's running agent (headless process or terminal). The run is recorded as stopped, not failed. */
export async function stopAgent(store: TaskStore, task: Task): Promise<boolean> {
  const l = liveRunFor(task.id);
  if (!l) { vscode.window.showInformationMessage(`Proofboard: no agent started from this window is running "${task.title}".`); return false; }
  await store.ledger!.updateRun(task.id, l.runId, { exitReason: 'stopped' });
  if (['running', 'needs_input'].includes(store.get(task.id)?.status ?? '')) await store.setStatus(task.id, 'needs_input', 'Agent stopped by you');
  l.stop();
  return true;
}

// ---------- launching ----------

export function agentFor(task: Task): AgentId {
  return task.executor?.agent ?? (cfg().get<AgentId>('defaultAgent') || 'claude');
}

function binFor(id: AdapterInfo['id']): { bin?: string; args: string[]; setting: string } {
  if (id === 'claude') return { bin: claudeBin(), args: [], setting: 'agenticPm.claudePath' };
  if (id === 'codex') return { bin: findBin('codex', cfg().get<string>('codexPath') || undefined), args: [], setting: 'agenticPm.codexPath' };
  const command = (cfg().get<string>('acpCommand') || '').trim();
  return { bin: command || undefined, args: cfg().get<string[]>('acpArgs') ?? [], setting: 'agenticPm.acpCommand' };
}

function envConfig(): EnvConfig {
  return {
    portBase: cfg().get<number>('portBase') ?? DEFAULT_ENV.portBase,
    portsPerTask: cfg().get<number>('portsPerTask') ?? DEFAULT_ENV.portsPerTask,
    maxSlots: DEFAULT_ENV.maxSlots,
  };
}

/**
 * Starts an agent on a task: Claude Code, Codex or an ACP agent, in a terminal (interactive) or headless
 * (structured events shown in a read-only terminal). Each start is a run record (PRD R12), gets its own
 * environment (ports, names, setup script; PRD R5), and respects the task's budget (PRD R17).
 * Returns false if it could not start.
 */
export async function launchAgent(store: TaskStore, task: Task, opts: LaunchOptions): Promise<boolean> {
  const root = store.root?.fsPath;
  if (!root) { vscode.window.showWarningMessage('Proofboard: open a folder first.'); return false; }
  if (!mcp) { vscode.window.showErrorMessage('Proofboard: the task server is not running. Reload the window.'); return false; }
  if (liveRunFor(task.id)) { vscode.window.showWarningMessage(`Proofboard: an agent is already running "${task.title}". Stop it first.`); return false; }

  const agentId = opts.agent ?? agentFor(task);
  if (agentId === 'manual') { vscode.window.showInformationMessage(`Proofboard: "${task.title}" is assigned to a human (executor: manual).`); return false; }
  const info = ADAPTERS[agentId];
  const { bin, args: binArgs, setting } = binFor(agentId);
  if (!bin) {
    const pick = await vscode.window.showErrorMessage(`Proofboard: ${info.label} was not found. Set ${setting}.`, 'Open setting');
    if (pick) vscode.commands.executeCommand('workbench.action.openSettings', setting);
    return false;
  }

  const blocking = blockers(task, store.tasks);
  if (blocking.length) {
    const go = await vscode.window.showWarningMessage(
      `"${task.title}" is blocked by: ${blocking.map(b => b.title).join(', ')}. Start anyway?`, { modal: true }, 'Start anyway');
    if (go !== 'Start anyway') return false;
  }

  const remaining = remainingBudget(task);
  if (remaining !== undefined && remaining <= 0) {
    const spent = taskSpend(task).usd;
    const go = await vscode.window.showWarningMessage(
      `"${task.title}" has used its budget (${fmtUsd(spent)} of ${fmtUsd(task.budget!.maxUsd!)}).`, { modal: true, detail: 'Raise the budget in the task form, or run once without a limit.' }, 'Run without limit');
    if (go !== 'Run without limit') return false;
  }

  if (!task.owner) {
    const name = (await run('git', ['config', 'user.name'], root, 5_000)).stdout.trim();
    if (name) await store.update(task.id, { owner: name });
  }
  const defaultModel = agentId === 'claude' ? claudeModel() : agentId === 'codex' ? (cfg().get<string>('codexModel') || undefined) : undefined;
  if (!task.executor) await store.update(task.id, { executor: { agent: agentId, model: defaultModel } });
  const ex = store.get(task.id)!.executor;
  const model = (ex?.agent === agentId ? ex?.model : undefined) ?? defaultModel;

  // Per-task environment: ports, compose/db names, .env.agentic, setup script.
  let vars: Record<string, string> = { APM_TASK_ID: task.id };
  if (cfg().get<boolean>('provisionEnv') ?? true) {
    try {
      const p = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Proofboard: preparing the environment for "${task.title}"…` },
        () => provision(root, store.get(task.id)!, store.tasks, opts.cwd, envConfig()));
      await store.update(task.id, { env: p.env });
      if (p.setup.ran) await store.addLog(task.id, `Setup script ran in ${path.basename(opts.cwd)} (ports ${p.env.portBase}–${p.env.portBase + p.env.portCount - 1})`);
      vars = p.vars;
    } catch (e: any) {
      await store.addLog(task.id, `Environment setup failed: ${e.message}`);
      vscode.window.showErrorMessage(`Proofboard: ${e.message}`);
      return false;
    }
  }

  const headless = agentId === 'acp' || (cfg().get<string>('agentMode') ?? 'terminal') === 'headless';
  const resume = info.resume ? opts.resume : undefined;
  const runId = `r${newId()}`;
  await store.ledger!.addRun(task.id, {
    id: runId, agent: agentId, model, cwd: opts.cwd,
    branch: opts.cwd !== root ? task.branch : undefined,
    baseCommit: await headCommit(opts.cwd),
    startedAt: new Date().toISOString(), outcome: 'running',
    sessionId: resume, mode: headless ? 'headless' : 'terminal',
  });
  await store.setStatus(task.id, 'running', opts.feedback ? `Agent resumed with review feedback (${info.label})` : `Agent started (${info.label}${headless ? ', headless' : ''})`);

  const fresh = store.get(task.id)!;
  const files = writeAgentFiles(root, fresh, store.tasks, mcp, runId);
  const name = `${info.label}: ${fresh.title.slice(0, 26)}`;

  // Prompt: Claude gets task context from its SessionStart hook; others get it inline (unless resuming).
  const instruction = opts.feedback ? feedbackPrompt(fresh, opts.feedback) : buildPrompt(fresh);
  const prompt = info.hooks || resume ? instruction + (opts.extra ? ' ' + opts.extra : '') : contextualPrompt(fresh, store.tasks, instruction, opts.extra);

  const budgetLeft = remaining !== undefined && remaining > 0 ? remaining : undefined;
  const procEnv: Record<string, string> = { ...vars };
  if (agentId === 'claude' && (cfg().get<boolean>('telemetry') ?? true)) Object.assign(procEnv, otelEnv(mcp.url.replace(/\/mcp$/, '/otel'), mcp.token, task.id, runId));
  if (agentId === 'codex') procEnv[CODEX_TOKEN_ENV] = mcp.token;
  const addDirs = agentId === 'codex' && opts.cwd !== root ? [gitCommonDir(opts.cwd)].filter((d): d is string => !!d) : [];
  const codexSandbox = (cfg().get<string>('codexSandbox') || 'workspace-write') as 'workspace-write';

  let stopFn: () => void = () => undefined;
  const onBudget = (spent: number, max: number) => {
    if (headless) { stopFn(); vscode.window.showWarningMessage(`Proofboard: stopped "${fresh.title}" at its budget (${fmtUsd(spent)} of ${fmtUsd(max)}).`); return; }
    vscode.window.showWarningMessage(`Proofboard: "${fresh.title}" reached its budget (${fmtUsd(spent)} of ${fmtUsd(max)}).`, 'Stop agent').then(p => {
      if (p) void stopAgent(store, store.get(task.id)!);
    });
  };
  const tracker = newTracker(store, task.id, runId, agentId, model, onBudget);

  if (!headless) {
    const command = agentId === 'claude'
      ? claudeCommand(bin, model ?? claudeModel(), files, fresh, undefined, { resume, prompt })
      : [bin, ...codexArgs({ model, cwd: opts.cwd, mcpUrl: mcp.url, prompt, resume, addDirs, sandbox: codexSandbox })].map(shq).join(' ');
    const term = vscode.window.createTerminal({ name, cwd: opts.cwd, env: terminalEnv(procEnv), iconPath: new vscode.ThemeIcon('hubot') });
    stopFn = () => term.dispose();
    live.set(runId, { taskId: task.id, runId, tracker, stop: () => stopFn(), terminal: term });
    const sub = vscode.window.onDidCloseTerminal(t => {
      if (t !== term) return;
      sub.dispose();
      live.delete(runId);
      // Claude's SessionEnd hook records the end; for Codex the terminal closing is the only signal.
      if (!info.hooks) {
        const stopped = store.get(task.id)?.runs.find(r => r.id === runId)?.exitReason === 'stopped';
        void tracker.finish({ ok: true, reason: stopped ? 'stopped' : 'terminal closed', code: t.exitStatus?.code ?? null });
      }
    });
    term.show(opts.preserveFocus);
    term.sendText(command);
    return true;
  }

  // Headless: the extension owns the process and renders its events.
  const out = new vscode.EventEmitter<string>();
  const write = (s: string) => out.fire(s.replace(/\r?\n/g, '\r\n') + '\r\n');
  const pty: vscode.Pseudoterminal = {
    onDidWrite: out.event,
    open: () => write(`Proofboard · ${info.label}${model ? ` (${model})` : ''} · task ${task.id} · run ${runId}\n${opts.cwd}\n`),
    close: () => { if (live.has(runId)) void stopAgent(store, store.get(task.id)!); },
  };
  const term = vscode.window.createTerminal({ name, pty, iconPath: new vscode.ThemeIcon('hubot') });
  term.show(opts.preserveFocus);
  const onEvent = (e: AgentEvent) => {
    void tracker.event(e);
    const line = describeEvent(e);
    if (line) write(line);
  };
  const rawFile = path.join(files.dir, `${runId}.${agentId}.jsonl`);
  const onRaw = (line: string) => { try { fs.appendFileSync(rawFile, line + '\n'); } catch { /* best effort */ } };
  if (agentId !== 'claude') await store.ledger!.updateRun(task.id, runId, { transcriptPath: rawFile });

  let proc: StartedProcess;
  if (agentId === 'acp') {
    const r = startAcp({
      command: bin, args: binArgs, cwd: opts.cwd, env: procEnv, prompt, mcp,
      onEvent, onStderr: s => onRaw(JSON.stringify({ stderr: s.trimEnd() })),
      onPermission: req => askPermission(fresh.title, req),
    });
    proc = { done: r.done, stop: r.stop };
  } else {
    const permissionMode = cfg().get<string>('headlessPermissionMode') || 'acceptEdits';
    const allowedTools = cfg().get<string[]>('allowedTools') ?? [];
    const args = agentId === 'claude'
      ? claudeArgs({ model: model ?? claudeModel(), mcpConfigFile: files.mcpConfigFile, settingsFile: files.settingsFile, prompt, resume, headless: true, permissionMode, allowedTools, maxBudgetUsd: budgetLeft, maxTurns: fresh.budget?.maxTurns })
      : codexArgs({ model, cwd: opts.cwd, mcpUrl: mcp.url, prompt, resume, headless: true, addDirs, sandbox: codexSandbox });
    proc = startLineAgent({
      bin, args, cwd: opts.cwd, env: procEnv,
      parse: agentId === 'claude' ? parseClaudeLine : parseCodexLine,
      onEvent, onRaw: agentId === 'claude' ? undefined : onRaw,
      onStderr: s => { if (/error|fatal/i.test(s)) write(`! ${s.trim().slice(0, 300)}`); },
    });
  }
  stopFn = () => proc.stop();
  live.set(runId, { taskId: task.id, runId, tracker, stop: () => stopFn(), terminal: term });
  void proc.done.then(async res => {
    live.delete(runId);
    await tracker.finish(res);
    write(`\n■ run ended: ${res.reason}${res.code !== null ? ` (exit ${res.code})` : ''}. Status: ${store.get(task.id)?.status}`);
  });
  return true;
}

/** ACP permission requests in headless runs: ask in a notification (no answer within 5 minutes = cancel). */
async function askPermission(title: string, req: PermissionRequest): Promise<string | undefined> {
  const items = req.options.slice(0, 4).map(o => o.name);
  const pick = await Promise.race([
    vscode.window.showWarningMessage(`Agent on "${title}" asks: ${req.title}`, ...items),
    new Promise<undefined>(r => setTimeout(() => r(undefined), 5 * 60_000)),
  ]);
  return req.options.find(o => o.name === pick)?.optionId;
}

/** Use case 2: run an agent on a task in the workspace folder itself. */
export async function runAgentOnTask(store: TaskStore, task: Task, agent?: AdapterInfo['id']) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Proofboard: open a folder first.'); return; }
  await launchAgent(store, task, { cwd: root.fsPath, agent });
}

/** Lets the user pick which agent runs a task this time (PRD R4: same task on any adapter). */
export async function pickAgent(task: Task): Promise<AdapterInfo['id'] | undefined> {
  const current = agentFor(task);
  const items = Object.values(ADAPTERS).map(a => ({
    label: a.label, id: a.id,
    description: [a.id === current ? 'task default' : '', binFor(a.id).bin ? '' : 'not configured'].filter(Boolean).join(' · '),
  }));
  const pick = await vscode.window.showQuickPick(items, { title: `Run "${task.title}" with…` });
  return pick?.id;
}
