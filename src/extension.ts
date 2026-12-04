import * as vscode from 'vscode';
import * as path from 'path';
import { TaskStore } from './store';
import { TaskTreeProvider, taskFromArg } from './tree';
import {
  Priority, Status, Task, NEXT_STATUS, STATUSES, STATUS_LABEL, MEMORY_KINDS, MemoryKind, TERMINAL, ACTIVE,
} from './schema';
import { nextReady, wouldCycle } from './graph';
import { runAgentOnTask, setMcp, getMcp, applyOtel, stopAgent, pickAgent as pickAdapter, onQuota, latestQuota, liveRunFor } from './agent';
import { parseOtlpMetrics, spendSummary, fmtUsd } from './cost';
import { startMcpServer, RunningMcp } from './mcpServer';
import { refreshContextFile } from './context';
import { planFromGoal } from './plan';
import { importTodos, openTodoLocation } from './todos';
import { generateReport } from './report';
import { usageReport, usageMarkdown } from './usage';
import { importIssues, openIssue } from './github';
import { syncTrackers, resolveConflicts, onLinkedStatusChange, createPullRequest, importSpecs } from './syncUi';
import { trackerRef } from './sync';
import { startTaskOnBranch } from './git';
import { BoardPanel } from './board';
import { TaskFormPanel } from './taskForm';
import { Integrations } from './integrations';
import {
  AgentsProvider, agentTask, runAgentIsolated, runManyIsolated, reviewAgent, removeAgent, openAgentWindow, releaseEnv,
} from './worktrees';
import { handleHook } from './hooks';
import { ReviewPanel, verifyTask, acceptTask, markDone } from './review';
import { gate } from './evidence';
import { osNotify } from './notify';

let server: RunningMcp | undefined;

export async function activate(context: vscode.ExtensionContext) {
  const store = new TaskStore();
  // Every human "move to Done" is evidence-gated with Verify / Review / Override choices (PRD R10).
  store.doneGuard = t => markDone(store, t);
  await store.load();

  // ---- MCP server: agents (and VS Code's own chat) read/write the board through it (PRD R19) ----
  const mcpChanged = new vscode.EventEmitter<void>();
  const restartMcp = async () => {
    await server?.close();
    server = undefined;
    setMcp(undefined);
    if (store.ledger) {
      try {
        const ledger = store.ledger;
        server = await startMcpServer(ledger, {
          agentName: 'agent',
          // Claude Code hooks from agent runs: live status, run records, protected-path blocking (PRD R10/R12/R16).
          onHook: (q, payload) => handleHook({ ledger, root: path.dirname(path.dirname(ledger.file)) }, q, payload),
          // Claude Code OpenTelemetry metrics tagged with task/run ids: live per-run cost (PRD R17).
          onOtel: async body => {
            for (const d of parseOtlpMetrics(body)) {
              if (ledger.get(d.taskId)?.runs.some(r => r.id === d.runId)) await applyOtel(store, d.taskId, d.runId, d.costUsd, d.tokens);
            }
          },
        });
        setMcp(server);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Agentic PM: could not start the task server. ${e?.message ?? e}`);
      }
    }
    mcpChanged.fire();
  };
  await restartMcp();
  context.subscriptions.push(vscode.lm.registerMcpServerDefinitionProvider('agenticPm.board', {
    onDidChangeMcpServerDefinitions: mcpChanged.event,
    provideMcpServerDefinitions: () => {
      const m = getMcp();
      return m ? [new vscode.McpHttpServerDefinition('Agentic PM Board', vscode.Uri.parse(m.url), { Authorization: `Bearer ${m.token}` }, '0.2.0')] : [];
    },
  }));

  const watcher = vscode.workspace.createFileSystemWatcher('**/.agentic-pm/tasks.json');
  watcher.onDidChange(() => store.load());
  watcher.onDidCreate(() => store.load());
  watcher.onDidDelete(() => store.load());

  // ---- Status bar ----
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'agenticPm.openBoard';
  const refreshStatus = () => {
    const n = (...s: Status[]) => store.tasks.filter(t => s.includes(t.status)).length;
    const input = n('needs_input');
    status.text = `$(checklist) ${n('running')} running${input ? ` · $(bell-dot) ${input} need input` : ''} · ${n('review')} review · ${n('ready')} ready`;
    status.tooltip = 'Agentic PM — click to open the board';
    status.backgroundColor = input ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    status.show();
  };

  // ---- Spend gauge (PRD R17): today / 7 days from run records, plus Claude's own quota report when known ----
  const spend = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  spend.command = 'agenticPm.openBoard';
  const refreshSpend = () => {
    const s = spendSummary(store.tasks);
    const q = latestQuota();
    const tilde = s.estimated ? '~' : '';
    spend.text = `$(credit-card) ${tilde}${fmtUsd(s.today)} today`;
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**Agent spend** (from run records)\n\n- Today: ${tilde}${fmtUsd(s.today)}\n- Last 7 days: ${tilde}${fmtUsd(s.week)}\n`);
    if (s.estimated) md.appendMarkdown('\n~ includes estimates (tokens × your configured prices)\n');
    if (q) {
      md.appendMarkdown(`\n**Claude plan usage** (as reported by Claude Code at ${q.at.slice(11, 16)})\n`);
      for (const w of q.windows) md.appendMarkdown(`\n- ${w.name.replace(/_/g, ' ')}: ${Math.round(w.utilization * 100)}%${w.resetsAt ? ` (resets ${new Date(w.resetsAt * 1000).toLocaleString()})` : ''}`);
    } else md.appendMarkdown('\nPlan quota: not reported yet (Claude reports it in headless runs).');
    spend.tooltip = md;
    if (store.tasks.some(t => t.runs.length)) spend.show(); else spend.hide();
  };
  context.subscriptions.push(spend, onQuota(() => refreshSpend()));

  // ---- Keep injected agent context current as tasks change (PRD R18) ----
  const refreshContexts = () => {
    const root = store.root?.fsPath;
    if (!root) return;
    for (const t of store.tasks) {
      if ([...ACTIVE, 'review'].includes(t.status)) {
        try { refreshContextFile(root, t, store.tasks); } catch { /* run dir may be gone */ }
      }
    }
  };
  store.onDidChange(() => { refreshStatus(); refreshSpend(); refreshContexts(); });

  // ---- Live status notifications (PRD R16) and auto-verify on review (PRD R10) ----
  store.onDidChangeStatus(async ({ task, to }) => {
    // Finished tasks give back their environment: teardown script, port block (PRD R5).
    if ((to === 'done' || to === 'cancelled') && store.get(task.id)?.env) await releaseEnv(store, store.get(task.id)!);
    if (to !== 'needs_input' && to !== 'review') return;
    const cfg = vscode.workspace.getConfiguration('agenticPm');
    let text: string;
    if (to === 'needs_input') {
      text = `Agent needs input: "${task.title}"`;
    } else {
      const t = store.get(task.id) ?? task;
      if ((t.checks.length || t.protectedPaths.length) && cfg.get<boolean>('autoVerify', true) && vscode.workspace.isTrusted) {
        await verifyTask(store, t, { by: 'auto', quiet: true });
      }
      const g = gate(store.get(task.id) ?? t);
      text = `Ready for review: "${task.title}"${g.required ? (g.ok ? ' — evidence passes' : ` — ${g.reasons.length} item(s) to resolve`) : ''}`;
    }
    if (cfg.get<boolean>('osNotifications', true) && !vscode.window.state.focused) osNotify('Agentic PM', text);
    const pick = await vscode.window.showInformationMessage(`Agentic PM — ${text}`, to === 'review' ? 'Open review' : 'Open task');
    const cur = store.get(task.id) ?? task;
    if (pick === 'Open review') ReviewPanel.show(store, cur);
    else if (pick) TaskFormPanel.show(store, cur);
  });

  const integrations = new Integrations(context, store);
  store.onDidComplete(t => { integrations.offerMarkDone(t); });
  // Linked GitHub/Linear issues follow the task (PRD R21): offered at review/done, automatic with auto-sync.
  store.onDidChangeStatus(({ task }) => {
    const t = store.get(task.id);
    if (t && trackerRef(t)) void onLinkedStatusChange(store, integrations, t);
  });

  /** Commands from the tree pass a node; from the palette there is none, so ask. */
  const pickTask = async (arg: unknown, filter?: (t: Task) => boolean): Promise<Task | undefined> => {
    const t = taskFromArg(arg) ?? agentTask(arg);
    if (t) return store.get(t.id);
    const list = store.tasks.filter(filter ?? (() => true));
    if (!list.length) { vscode.window.showInformationMessage('Agentic PM: no matching tasks.'); return; }
    const pick = await vscode.window.showQuickPick(
      list.map(t => ({ label: t.title, description: STATUS_LABEL[t.status], t })), { title: 'Pick a task' });
    return pick?.t;
  };

  const cmd = (id: string, fn: (...args: any[]) => any) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  cmd('agenticPm.addTask', async () => {
    const title = await vscode.window.showInputBox({ prompt: 'Task title' });
    if (!title) return;
    const goal = await vscode.window.showInputBox({ prompt: 'Goal — what must be true when done? (optional)' });
    const criteria = await vscode.window.showInputBox({ prompt: 'Acceptance criteria, separated by ";" (optional)' });
    const priority = await pickPriority('medium');
    const t = await store.add({
      title, goal: goal || undefined, priority: priority ?? 'medium',
      acceptanceCriteria: (criteria ?? '').split(';').map(s => s.trim()).filter(Boolean),
    });
    if (t) {
      const more = await vscode.window.showInformationMessage(`Added "${t.title}".`, 'Open details');
      if (more) TaskFormPanel.show(store, t);
    }
  });

  cmd('agenticPm.editTaskDetails', async (arg: unknown) => { const t = await pickTask(arg); if (t) TaskFormPanel.show(store, t); });

  cmd('agenticPm.openTask', async (arg: unknown) => {
    const t = await pickTask(arg);
    if (!t) return;
    type Action = vscode.QuickPickItem & { run: () => any };
    const actions: Action[] = [
      { label: '$(edit) Open details (spec, criteria, dependencies, memory)', run: () => TaskFormPanel.show(store, t) },
      { label: '$(eye) Review (diff, checks, criteria, runs)', run: () => ReviewPanel.show(store, t) },
      ...(t.checks.length || t.protectedPaths.length ? [{ label: '$(beaker) Verify (run checks + protected-files check)', run: () => verifyTask(store, t) }] : []),
      ...(liveRunFor(t.id) ? [{ label: '$(debug-stop) Stop the running agent', run: () => stopAgent(store, t) }] : []),
      { label: '$(play) Run agent on this task', run: () => runAgentOnTask(store, t) },
      { label: '$(hubot) Run with a different agent…', run: () => runWith(t) },
      { label: '$(repo-forked) Run agent in an isolated worktree', run: () => runAgentIsolated(store, t) },
      { label: '$(git-branch) Start on a git branch (by hand)', run: () => startTaskOnBranch(store, t) },
      { label: `$(arrow-right) Move to ${STATUS_LABEL[NEXT_STATUS[t.status]]}`, run: () => store.setStatus(t.id, NEXT_STATUS[t.status]) },
      { label: '$(list-selection) Set status…', run: () => setStatusPick(t) },
      { label: '$(references) Set dependencies…', run: () => setDependencies(t) },
      { label: '$(note) Add memory…', run: () => addMemory(t) },
    ];
    if (t.source?.type === 'todo') actions.push({ label: '$(go-to-file) Go to TODO in code', run: () => openTodoLocation(store, t) });
    if (t.source?.type === 'github') actions.push({ label: '$(github) Open issue on GitHub', run: () => openIssue(t) });
    if (t.branch) actions.push({ label: t.prUrl ? '$(git-pull-request) Open pull request' : '$(git-pull-request) Create pull request (spec, evidence, cost in the body)', run: () => createPullRequest(store, integrations, t) });
    if (trackerRef(t)) actions.push({ label: '$(sync) Sync with its issue (status, sub-issues, PR, report)', run: () => syncTrackers(store, integrations, { only: [t.id] }) });
    if (t.sync?.conflicts?.length) actions.push({ label: `$(warning) Resolve ${t.sync.conflicts.length} sync conflict(s)`, run: () => resolveConflicts(store) });
    if (t.source?.type === 'external' && t.source.url) {
      actions.push({ label: `$(link-external) Open in ${t.source.provider}`, run: () => integrations.openExternal(t) });
    }
    actions.push({ label: '$(trash) Delete task', run: () => confirmDelete(t) });
    const pick = await vscode.window.showQuickPick(actions, {
      title: t.title,
      placeHolder: [STATUS_LABEL[t.status], t.priority, t.spec.goal?.slice(0, 100) ?? t.description?.slice(0, 100)].filter(Boolean).join(' · '),
    });
    await pick?.run();
  });

  cmd('agenticPm.startNextReady', async () => {
    const t = nextReady(store.tasks);
    if (!t) { vscode.window.showInformationMessage('Agentic PM: no Ready task with all dependencies finished.'); return; }
    const mode = vscode.workspace.getConfiguration('agenticPm').get<string>('defaultRunMode', 'worktree');
    const ok = await vscode.window.showInformationMessage(
      `Start "${t.title}" (${t.priority}) ${mode === 'worktree' ? 'in an isolated worktree' : 'in this folder'}?`, 'Start', 'Start in this folder', 'Start isolated');
    if (!ok) return;
    const isolated = ok === 'Start isolated' || (ok === 'Start' && mode === 'worktree');
    if (isolated) await runAgentIsolated(store, t); else await runAgentOnTask(store, t);
  });

  cmd('agenticPm.runAgent', async (arg: unknown) => { const t = await pickTask(arg, x => !TERMINAL.includes(x.status)); if (t) await runAgentOnTask(store, t); });
  cmd('agenticPm.runAgentWith', async (arg: unknown) => { const t = await pickTask(arg, x => !TERMINAL.includes(x.status)); if (t) await runWith(t); });
  cmd('agenticPm.stopAgent', async (arg: unknown) => { const t = await pickTask(arg, x => !!liveRunFor(x.id)); if (t) await stopAgent(store, t); });
  cmd('agenticPm.startTask', async (arg: unknown) => { const t = await pickTask(arg); if (t) await startTaskOnBranch(store, t); });
  cmd('agenticPm.cycleStatus', async (arg: unknown) => { const t = await pickTask(arg); if (t) await store.setStatus(t.id, NEXT_STATUS[t.status]); });
  cmd('agenticPm.setStatus', async (arg: unknown) => { const t = await pickTask(arg); if (t) await setStatusPick(t); });
  cmd('agenticPm.markDone', async (arg: unknown) => { const t = await pickTask(arg, x => !TERMINAL.includes(x.status)); if (t) await store.setStatus(t.id, 'done'); });
  cmd('agenticPm.reviewTask', async (arg: unknown) => { const t = await pickTask(arg, x => x.status === 'review' || x.runs.length > 0); if (t) ReviewPanel.show(store, t); });
  cmd('agenticPm.verifyTask', async (arg: unknown) => { const t = await pickTask(arg, x => x.checks.length > 0 || x.protectedPaths.length > 0); if (t) await verifyTask(store, t); });
  cmd('agenticPm.acceptTask', async (arg: unknown) => { const t = await pickTask(arg, x => x.status === 'review'); if (t) await acceptTask(store, t); });
  cmd('agenticPm.setDependencies', async (arg: unknown) => { const t = await pickTask(arg); if (t) await setDependencies(t); });
  cmd('agenticPm.addMemory', async (arg: unknown) => { const t = await pickTask(arg); if (t) await addMemory(t); });
  cmd('agenticPm.editTask', async (arg: unknown) => { const t = await pickTask(arg); if (t) TaskFormPanel.show(store, t); });
  cmd('agenticPm.deleteTask', async (arg: unknown) => { const t = await pickTask(arg); if (t) await confirmDelete(t); });
  cmd('agenticPm.planFromGoal', () => planFromGoal(store));
  cmd('agenticPm.importTodos', () => importTodos(store));
  cmd('agenticPm.generateReport', () => generateReport(store));
  cmd('agenticPm.importIssues', () => importIssues(store));
  cmd('agenticPm.importSpecs', () => importSpecs(store));
  const WALKTHROUGH = `${context.extension.id}#gettingStarted`;
  cmd('agenticPm.getStarted', () => vscode.commands.executeCommand('workbench.action.openWalkthrough', WALKTHROUGH, false));
  if (!context.globalState.get('agenticPm.walkthroughShown')) {
    void context.globalState.update('agenticPm.walkthroughShown', true);
    void vscode.commands.executeCommand('workbench.action.openWalkthrough', WALKTHROUGH, false);
  }
  cmd('agenticPm.usageReport', async () => {
    if (!store.ledger) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }
    const PERIODS = [{ label: 'Last 7 days', days: 7 }, { label: 'Last 14 days', days: 14 }, { label: 'Last 28 days', days: 28 }, { label: 'All time', days: 0 }];
    const p = await vscode.window.showQuickPick(PERIODS, { title: 'Agentic PM usage report (local; nothing is sent)' });
    if (!p) return;
    const since = p.days ? new Date(Date.now() - p.days * 86_400_000).toISOString() : undefined;
    const md = usageMarkdown(usageReport(store.tasks, { since }), { extensionVersion: context.extension.packageJSON.version });
    const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
  });
  cmd('agenticPm.syncTrackers', () => syncTrackers(store, integrations));
  cmd('agenticPm.resolveSyncConflicts', () => resolveConflicts(store));
  cmd('agenticPm.createPullRequest', async (arg: unknown) => { const t = await pickTask(arg, x => !!x.branch); if (t) await createPullRequest(store, integrations, t); });
  cmd('agenticPm.refresh', () => store.load());
  cmd('agenticPm.copyMcpConfig', async () => {
    const m = getMcp();
    if (!m) { vscode.window.showWarningMessage('Agentic PM: task server not running.'); return; }
    await vscode.env.clipboard.writeText(JSON.stringify({ mcpServers: { 'agentic-pm': { type: 'http', url: m.url, headers: { Authorization: `Bearer ${m.token}` } } } }, null, 2));
    vscode.window.showInformationMessage('Agentic PM: MCP config copied. It is valid while this window is open.');
  });

  // Linear / Asana / Notion
  cmd('agenticPm.connectIntegration', () => integrations.connect());
  cmd('agenticPm.syncIntegrations', () => integrations.sync());
  cmd('agenticPm.disconnectIntegration', () => integrations.disconnect());

  // Kanban board
  cmd('agenticPm.openBoard', () => BoardPanel.show(context, store));

  // Parallel isolated agents
  const agents = new AgentsProvider(store);
  const pickAgent = async (arg: unknown) => {
    const t = agentTask(arg);
    if (t) return store.get(t.id);
    const withWt = store.tasks.filter(x => x.worktree);
    if (!withWt.length) { vscode.window.showInformationMessage('Agentic PM: no isolated agents.'); return; }
    return (await vscode.window.showQuickPick(withWt.map(x => ({ label: x.title, description: x.branch, x }))))?.x;
  };
  cmd('agenticPm.runAgentIsolated', async (arg: unknown) => { const t = await pickTask(arg, x => !TERMINAL.includes(x.status)); if (t) await runAgentIsolated(store, t); });
  cmd('agenticPm.runManyIsolated', () => runManyIsolated(store));
  cmd('agenticPm.reviewAgent', async (arg: unknown) => { const t = await pickAgent(arg); if (t) await reviewAgent(store, t); });
  cmd('agenticPm.mergeAgent', async (arg: unknown) => { const t = await pickAgent(arg); if (t) { await acceptTask(store, t); agents.refresh(); } });
  cmd('agenticPm.removeAgent', async (arg: unknown) => { const t = await pickAgent(arg); if (t) { await removeAgent(store, t); agents.refresh(); } });
  cmd('agenticPm.openAgentWindow', async (arg: unknown) => { const t = await pickAgent(arg); if (t) await openAgentWindow(t); });
  cmd('agenticPm.refreshAgents', () => agents.refresh());
  context.subscriptions.push(vscode.window.registerTreeDataProvider('agenticPm.agents', agents));

  async function runWith(t: Task) {
    const agent = await pickAdapter(t);
    if (!agent) return;
    const where = await vscode.window.showQuickPick(['In an isolated worktree', 'In this folder'], { title: `Where should ${agent} work?` });
    if (!where) return;
    if (where.startsWith('In an isolated')) await runAgentIsolated(store, t, { agent }); else await runAgentOnTask(store, t, agent);
  }

  async function setStatusPick(t: Task) {
    const pick = await vscode.window.showQuickPick(
      STATUSES.map(s => ({ label: STATUS_LABEL[s], description: s === t.status ? 'current' : undefined, s })), { title: `Status of "${t.title}"` });
    if (pick && pick.s !== t.status) await store.setStatus(t.id, pick.s);
  }

  async function setDependencies(t: Task) {
    const others = store.tasks.filter(o => o.id !== t.id);
    if (!others.length) { vscode.window.showInformationMessage('Agentic PM: no other tasks to depend on.'); return; }
    const picks = await vscode.window.showQuickPick(
      others.map(o => ({
        label: o.title, description: STATUS_LABEL[o.status], picked: t.dependsOn.includes(o.id), o,
        detail: wouldCycle(store.tasks, t.id, [o.id]) ? '⚠ would create a cycle' : undefined,
      })),
      { canPickMany: true, title: `"${t.title}" depends on…` });
    if (picks) await store.setDependsOn(t.id, picks.map(p => p.o.id));
  }

  async function addMemory(t: Task) {
    const kind = await vscode.window.showQuickPick(MEMORY_KINDS, { title: 'Kind of memory' });
    if (!kind) return;
    const text = await vscode.window.showInputBox({ prompt: `${kind} for "${t.title}"` });
    if (text) await store.addMemory(t.id, kind as MemoryKind, text);
  }

  async function confirmDelete(t: Task) {
    const ok = await vscode.window.showWarningMessage(`Delete "${t.title}"?`, { modal: true }, 'Delete');
    if (ok === 'Delete') await store.remove(t.id);
  }

  context.subscriptions.push(
    watcher,
    status,
    mcpChanged,
    (() => {
      const provider = new TaskTreeProvider(store);
      return vscode.window.createTreeView('agenticPm.tasks', {
        treeDataProvider: provider, dragAndDropController: provider, canSelectMany: true, showCollapseAll: true,
      });
    })(),
    vscode.workspace.onDidChangeWorkspaceFolders(async () => { await store.load(); await restartMcp(); }),
    { dispose: () => { server?.close(); } },
  );
  refreshStatus();
  refreshSpend();
}

async function pickPriority(current: Priority): Promise<Priority | undefined> {
  const order: Priority[] = ['high', 'medium', 'low'];
  const pick = await vscode.window.showQuickPick(
    order.map(p => ({ label: p, description: p === current ? 'current' : undefined })),
    { title: 'Priority' });
  return pick?.label as Priority | undefined;
}

export async function deactivate() { await server?.close(); }
