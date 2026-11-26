import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task } from './schema';
import { run } from './proc';

/** Integration: pull open GitHub issues for this repo into the board, via the `gh` CLI. */
export async function importIssues(store: TaskStore) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }

  const res = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Agentic PM: fetching GitHub issues…' },
    () => run('gh', ['issue', 'list', '--state', 'open', '--limit', '50', '--json', 'number,title,body,url,labels'], root.fsPath, 30_000),
  );
  if (res.code !== 0) {
    vscode.window.showErrorMessage(`Agentic PM: gh failed. Is this folder a GitHub repo and are you logged in (gh auth status)? ${res.stderr.slice(0, 200)}`);
    return;
  }

  const issues: { number: number; title: string; body: string; url: string; labels: { name: string }[] }[] = JSON.parse(res.stdout || '[]');
  const known = new Set(store.tasks.filter(t => t.source?.type === 'github').map(t => (t.source as any).number));
  const fresh = issues.filter(i => !known.has(i.number));
  if (!fresh.length) { vscode.window.showInformationMessage('Agentic PM: no new open issues.'); return; }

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
  vscode.window.showInformationMessage(`Agentic PM: imported ${picks.length} issues.`);
}

/** When a GitHub-backed task is done, ask before closing the issue. Closing is public, so never automatic. */
export async function offerCloseIssue(store: TaskStore, task: Task) {
  if (task.source?.type !== 'github' || !store.root) return;
  const choice = await vscode.window.showInformationMessage(
    `"${task.title}" is done. Close GitHub issue #${task.source.number}?`, 'Close issue', 'Not now');
  if (choice !== 'Close issue') return;

  const summary = [...(task.log ?? [])].reverse().find(l => l.text.startsWith('Agent:'))?.text;
  const comment = `Completed via Agentic PM.${summary ? `\n\n${summary}` : ''}`;
  const res = await run('gh', ['issue', 'close', String(task.source.number), '--comment', comment], store.root.fsPath, 30_000);
  if (res.code === 0) {
    vscode.window.showInformationMessage(`Agentic PM: closed #${task.source.number}.`);
    task.log!.push({ at: new Date().toISOString(), text: `Closed GitHub issue #${task.source.number}` });
    await store.save();
  } else {
    vscode.window.showErrorMessage(`Agentic PM: could not close #${task.source.number}. ${res.stderr.slice(0, 200)}`);
  }
}

export function openIssue(task: Task) {
  if (task.source?.type === 'github') vscode.env.openExternal(vscode.Uri.parse(task.source.url));
}
