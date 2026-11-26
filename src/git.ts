import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task } from './schema';
import { run } from './proc';
import { slugify } from './util';

/** Integration: "Start task" puts you on a git branch named after the task. */
export async function startTaskOnBranch(store: TaskStore, task: Task) {
  const root = store.root;
  if (!root) return;
  const cwd = root.fsPath;

  const inRepo = await run('git', ['rev-parse', '--is-inside-work-tree'], cwd, 10_000);
  if (inRepo.code !== 0) {
    vscode.window.showWarningMessage('Agentic PM: this folder is not a git repository, so no branch was created.');
    await store.setStatus(task.id, 'running');
    return;
  }

  const branch = task.branch ?? `task/${task.id.slice(0, 6)}-${slugify(task.title, 32)}`;
  const exists = (await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], cwd, 10_000)).code === 0;
  const res = await run('git', exists ? ['checkout', branch] : ['checkout', '-b', branch], cwd, 30_000);
  if (res.code !== 0) {
    vscode.window.showErrorMessage(`Agentic PM: git checkout failed. ${res.stderr.slice(0, 200)}`);
    return;
  }

  await store.update(task.id, { branch });
  await store.setStatus(task.id, 'running');
  vscode.window.showInformationMessage(`Agentic PM: on branch ${branch}`);
}
