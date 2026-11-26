import * as vscode from 'vscode';
import { TaskStore } from './store';
import { TaskTreeProvider, taskFromArg } from './tree';
import { Priority, Status, Task, NEXT_STATUS } from './types';
import { runAgentOnTask } from './agent';
import { planFromGoal } from './plan';
import { importTodos, openTodoLocation } from './todos';
import { generateReport } from './report';
import { importIssues, offerCloseIssue, openIssue } from './github';
import { startTaskOnBranch } from './git';
import { BoardPanel } from './board';
import { Integrations } from './integrations';
import {
  AgentsProvider, agentTask, runAgentIsolated, runManyIsolated, reviewAgent, mergeAgent, removeAgent, openAgentWindow,
} from './worktrees';

export function activate(context: vscode.ExtensionContext) {
  const store = new TaskStore();
  store.load();

  const watcher = vscode.workspace.createFileSystemWatcher('**/.agentic-pm/tasks.json');
  watcher.onDidChange(() => store.load());
  watcher.onDidCreate(() => store.load());
  watcher.onDidDelete(() => store.load());

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'agenticPm.tasks.focus';
  const refreshStatus = () => {
    const n = (s: Status) => store.tasks.filter(t => t.status === s).length;
    status.text = `$(checklist) ${n('doing')} doing · ${n('todo')} todo`;
    status.tooltip = 'Agentic PM';
    status.show();
  };
  store.onDidChange(refreshStatus);
  const integrations = new Integrations(context, store);
  store.onDidComplete(t => {
    offerCloseIssue(store, t);
    integrations.offerMarkDone(t);
  });

  /** Commands from the tree pass a node; from the palette there is none, so ask. */
  const pickTask = async (arg: unknown): Promise<Task | undefined> => {
    const t = taskFromArg(arg);
    if (t) return store.get(t.id);
    if (!store.tasks.length) { vscode.window.showInformationMessage('Agentic PM: no tasks yet.'); return; }
    const pick = await vscode.window.showQuickPick(
      store.tasks.map(t => ({ label: t.title, description: t.status, t })), { title: 'Pick a task' });
    return pick?.t;
  };

  const cmd = (id: string, fn: (...args: any[]) => any) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  cmd('agenticPm.addTask', async () => {
    const title = await vscode.window.showInputBox({ prompt: 'Task title' });
    if (!title) return;
    const description = await vscode.window.showInputBox({ prompt: 'Description (optional, Enter to skip)' });
    const priority = await pickPriority('medium');
    await store.add({ title, description: description || undefined, priority: priority ?? 'medium' });
  });

  cmd('agenticPm.openTask', async (arg: unknown) => {
    const t = await pickTask(arg);
    if (!t) return;
    type Action = vscode.QuickPickItem & { run: () => any };
    const actions: Action[] = [
      { label: '$(play) Run agent on this task', run: () => runAgentOnTask(store, t) },
      { label: '$(repo-forked) Run agent in an isolated worktree', run: () => runAgentIsolated(store, t) },
      { label: '$(git-branch) Start on a git branch', run: () => startTaskOnBranch(store, t) },
      { label: `$(arrow-right) Move to ${NEXT_STATUS[t.status]}`, run: () => store.setStatus(t.id, NEXT_STATUS[t.status]) },
      { label: '$(edit) Edit title / description / priority', run: () => editTask(t) },
    ];
    if (t.source?.type === 'todo') actions.push({ label: '$(go-to-file) Go to TODO in code', run: () => openTodoLocation(store, t) });
    if (t.source?.type === 'github') actions.push({ label: '$(github) Open issue on GitHub', run: () => openIssue(t) });
    if (t.source?.type === 'external' && t.source.url) {
      actions.push({ label: `$(link-external) Open in ${t.source.provider}`, run: () => integrations.openExternal(t) });
    }
    actions.push({ label: '$(trash) Delete task', run: () => confirmDelete(t) });
    const pick = await vscode.window.showQuickPick(actions, {
      title: t.title,
      placeHolder: [t.status, t.priority, t.description?.slice(0, 120)].filter(Boolean).join(' · '),
    });
    await pick?.run();
  });

  cmd('agenticPm.runAgent', async (arg: unknown) => { const t = await pickTask(arg); if (t) await runAgentOnTask(store, t); });
  cmd('agenticPm.startTask', async (arg: unknown) => { const t = await pickTask(arg); if (t) await startTaskOnBranch(store, t); });
  cmd('agenticPm.cycleStatus', async (arg: unknown) => { const t = await pickTask(arg); if (t) await store.setStatus(t.id, NEXT_STATUS[t.status]); });
  cmd('agenticPm.markDone', async (arg: unknown) => { const t = await pickTask(arg); if (t) await store.setStatus(t.id, 'done'); });
  cmd('agenticPm.editTask', async (arg: unknown) => { const t = await pickTask(arg); if (t) await editTask(t); });
  cmd('agenticPm.deleteTask', async (arg: unknown) => { const t = await pickTask(arg); if (t) await confirmDelete(t); });
  cmd('agenticPm.planFromGoal', () => planFromGoal(store));
  cmd('agenticPm.importTodos', () => importTodos(store));
  cmd('agenticPm.generateReport', () => generateReport(store));
  cmd('agenticPm.importIssues', () => importIssues(store));
  cmd('agenticPm.refresh', () => store.load());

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
  cmd('agenticPm.runAgentIsolated', async (arg: unknown) => { const t = await pickTask(arg); if (t) await runAgentIsolated(store, t); });
  cmd('agenticPm.runManyIsolated', () => runManyIsolated(store));
  cmd('agenticPm.reviewAgent', async (arg: unknown) => { const t = await pickAgent(arg); if (t) await reviewAgent(store, t); });
  cmd('agenticPm.mergeAgent', async (arg: unknown) => { const t = await pickAgent(arg); if (t) { await mergeAgent(store, t); agents.refresh(); } });
  cmd('agenticPm.removeAgent', async (arg: unknown) => { const t = await pickAgent(arg); if (t) { await removeAgent(store, t); agents.refresh(); } });
  cmd('agenticPm.openAgentWindow', async (arg: unknown) => { const t = await pickAgent(arg); if (t) await openAgentWindow(t); });
  cmd('agenticPm.refreshAgents', () => agents.refresh());
  context.subscriptions.push(vscode.window.registerTreeDataProvider('agenticPm.agents', agents));

  async function editTask(t: Task) {
    const title = await vscode.window.showInputBox({ prompt: 'Title', value: t.title });
    if (title === undefined) return;
    const description = await vscode.window.showInputBox({ prompt: 'Description', value: t.description ?? '' });
    if (description === undefined) return;
    const priority = await pickPriority(t.priority);
    if (!priority) return;
    await store.update(t.id, { title: title || t.title, description: description || undefined, priority });
  }

  async function confirmDelete(t: Task) {
    const ok = await vscode.window.showWarningMessage(`Delete "${t.title}"?`, { modal: true }, 'Delete');
    if (ok === 'Delete') await store.remove(t.id);
  }

  context.subscriptions.push(
    watcher,
    status,
    (() => {
      const provider = new TaskTreeProvider(store);
      return vscode.window.createTreeView('agenticPm.tasks', {
        treeDataProvider: provider, dragAndDropController: provider, canSelectMany: true, showCollapseAll: true,
      });
    })(),
    vscode.workspace.onDidChangeWorkspaceFolders(() => store.load()),
  );
  refreshStatus();
}

async function pickPriority(current: Priority): Promise<Priority | undefined> {
  const order: Priority[] = ['high', 'medium', 'low'];
  const pick = await vscode.window.showQuickPick(
    order.map(p => ({ label: p, description: p === current ? 'current' : undefined })),
    { title: 'Priority' });
  return pick?.label as Priority | undefined;
}

export function deactivate() {}
