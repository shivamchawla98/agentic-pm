import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task } from './schema';
import { run } from './proc';

/** Integration: pull open GitHub issues for this repo into the board, via the `gh` CLI. */
export async function importIssues(store: TaskStore) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Proofboard: open a folder first.'); return; }

  const res = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Proofboard: fetching GitHub issues…' },
    () => run('gh', ['issue', 'list', '--state', 'open', '--limit', '50', '--json', 'number,title,body,url,labels'], root.fsPath, 30_000),
  );
  if (res.code !== 0) {
    vscode.window.showErrorMessage(`Proofboard: gh failed. Is this folder a GitHub repo and are you logged in (gh auth status)? ${res.stderr.slice(0, 200)}`);
    return;
  }

  const issues: { number: number; title: string; body: string; url: string; labels: { name: string }[] }[] = JSON.parse(res.stdout || '[]');
  const known = new Set(store.tasks.filter(t => t.source?.type === 'github').map(t => (t.source as any).number));
  const fresh = issues.filter(i => !known.has(i.number));
  if (!fresh.length) { vscode.window.showInformationMessage('Proofboard: no new open issues.'); return; }

  const picks = await vscode.window.showQuickPick(
    fresh.map(i => ({ label: `#${i.number} ${i.title}`, detail: i.labels.map(l => l.name).join(', '), picked: true, i })),
    { canPickMany: true, title: `Import ${fresh.length} GitHub issues` },
  );
  if (!picks?.length) return;

  await store.addMany(picks.map(({ i }) => ({
    title: i.title,
    description: (i.body || '').slice(0, 2000) || undefined,
    priority: i.labels.some(l => /bug|urgent|p0|p1|critical/i.test(l.name)) ? 'high' as const : 'medium' as const,
    source: { type: 'github' as const, number: i.number, url: i.url },
  })));
  vscode.window.showInformationMessage(`Proofboard: imported ${picks.length} issue${picks.length === 1 ? "" : "s"}.`);
}

export function openIssue(task: Task) {
  if (task.source?.type === 'github') vscode.env.openExternal(vscode.Uri.parse(task.source.url));
}
