import * as vscode from 'vscode';
import { TaskStore } from './store';
import { askClaude } from './proc';
import { extractJsonArray, toPlannedTasks } from './util';

/** Use case 3: turn a one-line goal into a reviewed list of tasks. */
export async function planFromGoal(store: TaskStore) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }

  const goal = await vscode.window.showInputBox({
    prompt: 'Describe a goal. Claude will break it into tasks.',
    placeHolder: 'e.g. Add user login with email + password',
  });
  if (!goal) return;

  const existing = store.tasks.filter(t => t.status !== 'done').map(t => `- ${t.title}`).join('\n') || '(none)';
  const prompt = [
    'You are a project planner for the code in the current directory. Look at the codebase if useful.',
    `Goal: ${goal}`,
    `Open tasks that already exist (do not duplicate):\n${existing}`,
    'Break the goal into 3 to 8 concrete, independently completable engineering tasks.',
    'Give each a short unique "key". List in "dependsOn" the keys of tasks that must finish first (only real prerequisites, no cycles).',
    'Give each 1-4 testable acceptance criteria.',
    'Respond with ONLY a JSON array, no prose, no code fences. Each item:',
    '{"key": "<short-id>", "title": "<imperative, under 80 chars>", "description": "<1-3 sentences>", "priority": "high"|"medium"|"low", "acceptanceCriteria": ["<testable statement>"], "dependsOn": ["<key>"]}',
  ].join('\n\n');

  let planned;
  try {
    const text = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Agentic PM: Claude is planning…', cancellable: false },
      () => askClaude(prompt, root.fsPath),
    );
    planned = toPlannedTasks(extractJsonArray(text));
  } catch (e: any) {
    vscode.window.showErrorMessage(`Agentic PM: planning failed. ${e.message}`);
    return;
  }
  if (!planned.length) { vscode.window.showWarningMessage('Agentic PM: Claude returned no tasks.'); return; }

  const titleOf = new Map(planned.map(p => [p.key, p.title]));
  const picks = await vscode.window.showQuickPick(
    planned.map(p => ({
      label: p.title,
      description: [p.priority, p.dependsOnKeys.length ? `after: ${p.dependsOnKeys.map(k => titleOf.get(k)).join(', ')}` : ''].filter(Boolean).join(' · '),
      detail: [p.description, p.acceptanceCriteria.length ? `✓ ${p.acceptanceCriteria.join(' · ')}` : ''].filter(Boolean).join('  —  '),
      picked: true, p,
    })),
    { canPickMany: true, title: `Plan for: ${goal}`, placeHolder: 'Untick anything you do not want, then press Enter', matchOnDetail: true },
  );
  if (!picks?.length) return;

  // Dependencies on unticked tasks are dropped by the ledger (unknown keys resolve to nothing).
  await store.addMany(picks.map(({ p }) => ({
    key: p.key, title: p.title, description: p.description, priority: p.priority, goal,
    acceptanceCriteria: p.acceptanceCriteria, dependsOnKeys: p.dependsOnKeys,
    source: { type: 'plan' as const, goal },
  })));
  vscode.window.showInformationMessage(`Agentic PM: added ${picks.length} tasks.`);
}
