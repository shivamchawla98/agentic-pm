import * as vscode from 'vscode';
import * as path from 'path';
import { TaskStore } from './store';
import { Task } from './types';
import { claudeBin, claudeModel } from './proc';

/** Use case 2: hand a task to Claude Code in a visible terminal in the current folder. */
export async function runAgentOnTask(store: TaskStore, task: Task) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }
  await store.setStatus(task.id, 'doing');
  launchAgentTerminal(store.get(task.id)!, {
    cwd: root.fsPath,
    tasksFile: path.join(root.fsPath, '.agentic-pm', 'tasks.json'),
  });
  const t = store.get(task.id)!;
  (t.log ??= []).push({ at: new Date().toISOString(), text: 'Agent run started' });
  await store.save();
}

export interface LaunchOptions {
  cwd: string;
  /** Absolute path, so agents in worktrees update the main board, not their own copy. */
  tasksFile: string;
  extra?: string[];
  preserveFocus?: boolean;
}

export function buildAgentPrompt(task: Task, tasksFile: string, extra: string[] = []): string {
  return [
    `You are working on a task tracked in ${tasksFile} (task id "${task.id}").`,
    `Task: ${task.title}`,
    task.description ? `Details: ${task.description}` : '',
    task.source?.type === 'todo' ? `It comes from a TODO comment at ${task.source.file}:${task.source.line}. Remove that comment once resolved.` : '',
    task.source?.type === 'github' ? `It tracks GitHub issue #${task.source.number} (${task.source.url}).` : '',
    task.source?.type === 'external' ? `It tracks a ${task.source.provider} item${task.source.url ? ` (${task.source.url})` : ''}.` : '',
    ...extra,
    `When you finish, edit ${tasksFile}: set this task's "status" to "done" and append`,
    'to its "log" array an object {"at": <ISO timestamp>, "text": "Agent: <one-sentence summary of what you changed>"}.',
    'Keep the file valid JSON and do not change other tasks.',
  ].filter(Boolean).join('\n');
}

export function launchAgentTerminal(task: Task, opts: LaunchOptions) {
  const term = vscode.window.createTerminal({
    name: `Agent: ${task.title.slice(0, 28)}`,
    cwd: opts.cwd,
    iconPath: new vscode.ThemeIcon('hubot'),
  });
  term.show(opts.preserveFocus);
  const prompt = buildAgentPrompt(task, opts.tasksFile, opts.extra);
  term.sendText(`${shellQuote(claudeBin())} --model ${claudeModel()} ${shellQuote(prompt)}`);
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
