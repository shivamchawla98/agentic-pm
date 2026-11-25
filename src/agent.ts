import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task } from './types';
import { claudeBin, claudeModel } from './proc';

/** Use case 2: hand a task to Claude Code in a visible terminal so the user can watch and approve. */
export async function runAgentOnTask(store: TaskStore, task: Task) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }

  await store.setStatus(task.id, 'doing');
  const fresh = store.get(task.id)!;
  fresh.log!.push({ at: new Date().toISOString(), text: 'Agent run started' });
  await store.save();

  const lines = [
    `You are working on a task tracked in .agentic-pm/tasks.json (task id "${task.id}").`,
    `Task: ${task.title}`,
    task.description ? `Details: ${task.description}` : '',
    task.source?.type === 'todo' ? `It comes from a TODO comment at ${task.source.file}:${task.source.line}. Remove that comment once resolved.` : '',
    task.source?.type === 'github' ? `It tracks GitHub issue #${task.source.number} (${task.source.url}).` : '',
    task.branch ? `Work on git branch ${task.branch}.` : '',
    'When you finish, edit .agentic-pm/tasks.json: set this task\'s "status" to "done" and append',
    'to its "log" array an object {"at": <ISO timestamp>, "text": "Agent: <one-sentence summary of what you changed>"}.',
    'Keep the file valid JSON and do not change other tasks.',
  ].filter(Boolean);

  const term = vscode.window.createTerminal({ name: `Agent: ${task.title.slice(0, 28)}`, cwd: root });
  term.show();
  term.sendText(`${shellQuote(claudeBin())} --model ${claudeModel()} ${shellQuote(lines.join('\n'))}`);
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
