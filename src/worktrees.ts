import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { TaskStore } from './store';
import { Task } from './types';
import { run } from './proc';
import { slugify } from './util';
import { launchAgentTerminal } from './agent';

/**
 * Parallel agents: each task gets its own git worktree (a separate checkout on its own branch),
 * so several agents can edit code at the same time without touching your working copy or each other.
 */

async function repoRoot(cwd: string): Promise<string | undefined> {
  const r = await run('git', ['rev-parse', '--show-toplevel'], cwd, 10_000);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

export async function runAgentIsolated(store: TaskStore, task: Task, opts: { quiet?: boolean } = {}) {
  const root = store.root?.fsPath;
  if (!root) return;
  const repo = await repoRoot(root);
  if (!repo) { vscode.window.showWarningMessage('Agentic PM: isolated agents need a git repository.'); return; }
  const hasCommit = (await run('git', ['rev-parse', '--verify', 'HEAD'], repo, 10_000)).code === 0;
  if (!hasCommit) { vscode.window.showWarningMessage('Agentic PM: make at least one commit before running isolated agents.'); return; }

  const branch = task.branch ?? `task/${task.id.slice(0, 6)}-${slugify(task.title, 32)}`;
  let wt = task.worktree;

  if (!wt || !fs.existsSync(wt)) {
    wt = path.join(path.dirname(repo), `${path.basename(repo)}-agents`, path.basename(branch));
    const branchExists = (await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo, 10_000)).code === 0;
    const args = branchExists ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-b', branch, wt];
    const res = await run('git', args, repo, 60_000);
    if (res.code !== 0) {
      vscode.window.showErrorMessage(`Agentic PM: could not create worktree. ${res.stderr.slice(0, 250)}`);
      return;
    }
  }

  await store.update(task.id, { branch, worktree: wt });
  await store.setStatus(task.id, 'doing');
  const tasksFile = path.join(root, '.agentic-pm', 'tasks.json');
  launchAgentTerminal(store.get(task.id)!, {
    cwd: wt,
    tasksFile,
    extra: [
      `You are in an isolated git worktree on branch ${branch}. Only change files inside ${wt}.`,
      `When the work is done, commit it on this branch with a clear message (git add -A && git commit). Do not merge or push.`,
    ],
    preserveFocus: opts.quiet,
  });
}

export async function runManyIsolated(store: TaskStore) {
  const candidates = store.tasks.filter(t => t.status === 'todo');
  if (!candidates.length) { vscode.window.showInformationMessage('Agentic PM: no Todo tasks to run.'); return; }
  const picks = await vscode.window.showQuickPick(
    candidates.map(t => ({ label: t.title, description: t.priority, t })),
    { canPickMany: true, title: 'Run agents in parallel (each in its own worktree)', placeHolder: 'Pick up to 5 tasks' },
  );
  if (!picks?.length) return;
  if (picks.length > 5) { vscode.window.showWarningMessage('Agentic PM: pick at most 5 tasks at once.'); return; }
  const ok = await vscode.window.showWarningMessage(
    `Start ${picks.length} agents in parallel? Each opens its own terminal and branch. Every agent run uses Claude credits.`,
    { modal: true }, 'Start agents');
  if (ok !== 'Start agents') return;
  for (const p of picks) await runAgentIsolated(store, p.t, { quiet: true });
}

// ---------- Agents view ----------

interface AgentInfo { task: Task; dirty: number; ahead: number; exists: boolean; }

export class AgentsProvider implements vscode.TreeDataProvider<AgentInfo> {
  private _change = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._change.event;
  constructor(private store: TaskStore) { store.onDidChange(() => this._change.fire()); }
  refresh() { this._change.fire(); }

  async getChildren(): Promise<AgentInfo[]> {
    const root = this.store.root?.fsPath;
    if (!root) return [];
    const out: AgentInfo[] = [];
    for (const task of this.store.tasks.filter(t => t.worktree)) {
      const exists = fs.existsSync(task.worktree!);
      let dirty = 0, ahead = 0;
      if (exists) {
        const st = await run('git', ['status', '--porcelain'], task.worktree!, 10_000);
        dirty = st.stdout.split('\n').filter(Boolean).length;
        const cnt = await run('git', ['rev-list', '--count', `HEAD..${task.branch}`], root, 10_000);
        ahead = parseInt(cnt.stdout.trim(), 10) || 0;
      }
      out.push({ task, dirty, ahead, exists });
    }
    return out;
  }

  getTreeItem(a: AgentInfo): vscode.TreeItem {
    const item = new vscode.TreeItem(a.task.title);
    item.id = `agent-${a.task.id}`;
    const state = !a.exists ? 'worktree missing' : a.task.status === 'done' ? 'done' : 'working';
    item.description = `${state} · ${a.ahead} commit${a.ahead === 1 ? '' : 's'}${a.dirty ? ` · ${a.dirty} uncommitted` : ''}`;
    item.iconPath = new vscode.ThemeIcon(a.task.status === 'done' ? 'pass-filled' : 'loading~spin');
    item.tooltip = `${a.task.branch}\n${a.task.worktree}`;
    item.contextValue = 'agent';
    item.command = { command: 'agenticPm.reviewAgent', title: 'Review changes', arguments: [a] };
    return item;
  }
}

export function agentTask(arg: unknown): Task | undefined {
  return (arg as AgentInfo | undefined)?.task;
}

export async function reviewAgent(store: TaskStore, task: Task) {
  const root = store.root?.fsPath;
  if (!root || !task.branch) return;
  const log = await run('git', ['log', '--oneline', `HEAD..${task.branch}`], root, 15_000);
  const diff = await run('git', ['diff', `HEAD...${task.branch}`], root, 30_000);
  const pending = task.worktree && fs.existsSync(task.worktree)
    ? (await run('git', ['diff', 'HEAD'], task.worktree, 30_000)).stdout : '';
  const body = [
    `# Agent changes for: ${task.title}`,
    `# Branch: ${task.branch}`,
    `# Commits not yet merged:`,
    ...(log.stdout.trim() ? log.stdout.trim().split('\n').map(l => `#   ${l}`) : ['#   (none)']),
    '',
    diff.stdout || '# (no committed changes)',
    pending ? `\n# ---- Uncommitted changes in worktree ----\n${pending}` : '',
  ].join('\n');
  const doc = await vscode.workspace.openTextDocument({ content: body, language: 'diff' });
  await vscode.window.showTextDocument(doc, { preview: true });
}

export async function mergeAgent(store: TaskStore, task: Task) {
  const root = store.root?.fsPath;
  if (!root || !task.branch) return;
  const repo = await repoRoot(root);
  if (!repo) return;
  const dirty = (await run('git', ['status', '--porcelain', '--untracked-files=no'], repo, 10_000)).stdout.trim();
  if (dirty) { vscode.window.showWarningMessage('Agentic PM: commit or stash your own changes before merging an agent branch.'); return; }
  const current = (await run('git', ['branch', '--show-current'], repo, 10_000)).stdout.trim() || 'HEAD';
  const ok = await vscode.window.showWarningMessage(
    `Merge ${task.branch} into ${current}?`, { modal: true, detail: 'This is a local merge. Nothing is pushed.' }, 'Merge');
  if (ok !== 'Merge') return;
  const res = await run('git', ['merge', '--no-ff', '-m', `Merge ${task.branch}: ${task.title}`, task.branch], repo, 60_000);
  if (res.code !== 0) {
    vscode.window.showErrorMessage(`Agentic PM: merge did not complete (conflicts?). Resolve in Source Control. ${res.stderr.slice(0, 200)}`);
    return;
  }
  (store.get(task.id)!.log ??= []).push({ at: new Date().toISOString(), text: `Merged ${task.branch} into ${current}` });
  await store.save();
  await store.setStatus(task.id, 'done');
  const clean = await vscode.window.showInformationMessage(`Merged ${task.branch}. Remove its worktree?`, 'Remove worktree', 'Keep');
  if (clean === 'Remove worktree') await removeAgent(store, task, { skipConfirm: true });
}

export async function removeAgent(store: TaskStore, task: Task, opts: { skipConfirm?: boolean } = {}) {
  const root = store.root?.fsPath;
  if (!root || !task.worktree) return;
  if (!opts.skipConfirm) {
    const ok = await vscode.window.showWarningMessage(
      `Remove the worktree for "${task.title}"?`,
      { modal: true, detail: `${task.worktree}\nThe branch ${task.branch} is kept. Uncommitted changes in the worktree block removal.` },
      'Remove');
    if (ok !== 'Remove') return;
  }
  if (fs.existsSync(task.worktree)) {
    const res = await run('git', ['worktree', 'remove', task.worktree], root, 30_000);
    if (res.code !== 0) {
      vscode.window.showErrorMessage(`Agentic PM: worktree not removed (it may have uncommitted changes). ${res.stderr.slice(0, 200)}`);
      return;
    }
  } else {
    await run('git', ['worktree', 'prune'], root, 10_000);
  }
  await store.update(task.id, { worktree: undefined });
}

export async function openAgentWindow(task: Task) {
  if (task.worktree && fs.existsSync(task.worktree)) {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(task.worktree), { forceNewWindow: true });
  }
}
