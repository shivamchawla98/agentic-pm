import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task, newId } from './schema';
import { blockers } from './graph';
import { claudeBin, claudeModel, run } from './proc';
import { writeAgentFiles, claudeCommand } from './context';
import { headCommit } from './evidence';
import { RunningMcp } from './mcpServer';

/** The extension's MCP server, set at activation. Agents report through it. */
let mcp: RunningMcp | undefined;
export function setMcp(m: RunningMcp | undefined) { mcp = m; }
export function getMcp() { return mcp; }

export interface LaunchOptions {
  /** Directory the agent works in: workspace root, or an isolated worktree. */
  cwd: string;
  /** Extra instruction appended to the prompt (e.g. worktree rules). */
  extra?: string;
  preserveFocus?: boolean;
  /** Continue this Claude session (Request changes) instead of starting a new one. */
  resume?: string;
  /** Replaces the default task prompt (e.g. review feedback). */
  prompt?: string;
}

/**
 * Starts Claude Code on a task in a visible terminal, wired to the board's MCP server and with
 * task context injected at session start/resume/compaction. Returns false if it could not start.
 */
export async function launchAgent(store: TaskStore, task: Task, opts: LaunchOptions): Promise<boolean> {
  const root = store.root?.fsPath;
  if (!root) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return false; }
  if (!mcp) { vscode.window.showErrorMessage('Agentic PM: the task server is not running. Reload the window.'); return false; }

  const blocking = blockers(task, store.tasks);
  if (blocking.length) {
    const go = await vscode.window.showWarningMessage(
      `"${task.title}" is blocked by: ${blocking.map(b => b.title).join(', ')}. Start anyway?`, { modal: true }, 'Start anyway');
    if (go !== 'Start anyway') return false;
  }

  if (!task.owner) {
    const name = (await run('git', ['config', 'user.name'], root, 5_000)).stdout.trim();
    if (name) await store.update(task.id, { owner: name });
  }
  if (!task.executor) await store.update(task.id, { executor: { agent: 'claude', model: claudeModel() } });

  // Each attempt is a run record (PRD R12); hooks report against its id.
  const model = store.get(task.id)!.executor?.model ?? claudeModel();
  const runId = `r${newId()}`;
  await store.ledger!.addRun(task.id, {
    id: runId, agent: 'claude', model, cwd: opts.cwd,
    branch: opts.cwd !== root ? task.branch : undefined,
    baseCommit: await headCommit(opts.cwd),
    startedAt: new Date().toISOString(), outcome: 'running',
    sessionId: opts.resume,
  });
  await store.setStatus(task.id, 'running', opts.resume ? 'Agent resumed with review feedback' : 'Agent started');

  const fresh = store.get(task.id)!;
  const files = writeAgentFiles(root, fresh, store.tasks, mcp, runId);
  const term = vscode.window.createTerminal({
    name: `Agent: ${fresh.title.slice(0, 28)}`,
    cwd: opts.cwd,
    iconPath: new vscode.ThemeIcon('hubot'),
  });
  term.show(opts.preserveFocus);
  term.sendText(claudeCommand(claudeBin(), model, files, fresh, opts.extra, { resume: opts.resume, prompt: opts.prompt }));
  return true;
}

/** Use case 2: run an agent on a task in the workspace folder itself. */
export async function runAgentOnTask(store: TaskStore, task: Task) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }
  await launchAgent(store, task, { cwd: root.fsPath });
}
