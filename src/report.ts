import * as vscode from 'vscode';
import { TaskStore } from './store';
import { askClaude, run } from './proc';

/** Use case 5: a standup / status report written by Claude from tasks and recent git history. */
export async function generateReport(store: TaskStore) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }

  const kind = await vscode.window.showQuickPick(
    [
      { label: 'Daily standup', detail: 'Yesterday / today / blockers', days: 1 },
      { label: 'Weekly status', detail: 'Progress, risks, next week', days: 7 },
    ],
    { title: 'Agentic PM: which report?' },
  );
  if (!kind) return;

  const git = await run('git', ['log', `--since=${kind.days}.days`, '--pretty=format:%h %ad %s', '--date=short'], root.fsPath, 15_000);
  const commits = git.code === 0 && git.stdout.trim() ? git.stdout.trim() : '(no git history available)';
  const tasks = store.tasks.map(t => ({
    title: t.title, status: t.status, priority: t.priority,
    recent: (t.log ?? []).slice(-3).map(l => `${l.at.slice(0, 10)} ${l.text}`),
  }));

  const prompt = [
    `Write a concise ${kind.label.toLowerCase()} in Markdown for this project.`,
    kind.days === 1
      ? 'Sections: ## Done, ## In progress, ## Next, ## Blockers. Bullet points, no fluff.'
      : 'Sections: ## Summary (2-3 sentences), ## Shipped, ## In progress, ## Risks, ## Next week. Bullet points.',
    'Base it only on the data below. If a section has nothing, write "Nothing to report."',
    'Respond with ONLY the Markdown report.',
    `Tasks (JSON):\n${JSON.stringify(tasks, null, 2)}`,
    `Commits in the last ${kind.days} day(s):\n${commits}`,
  ].join('\n\n');

  let md: string;
  try {
    md = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Agentic PM: Claude is writing the report…' },
      () => askClaude(prompt, root.fsPath),
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(`Agentic PM: report failed. ${e.message}`);
    return;
  }

  const date = new Date().toISOString().slice(0, 10);
  const name = `${date}-${kind.days === 1 ? 'standup' : 'weekly'}.md`;
  const uri = vscode.Uri.joinPath(root, '.agentic-pm', 'reports', name);
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
  await vscode.workspace.fs.writeFile(uri, Buffer.from(`# ${kind.label} — ${date}\n\n${md.trim()}\n`));
  await vscode.commands.executeCommand('markdown.showPreview', uri);
}
