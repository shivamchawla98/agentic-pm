import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Status, COLUMNS, TERMINAL } from './schema';
import { blockers } from './graph';
import { gate, Gate } from './evidence';
import { boardHtml } from './boardHtml';

/** Kanban board: a webview with Todo / Doing / Done columns and drag-and-drop between them. */
export class BoardPanel {
  private static current: BoardPanel | undefined;
  private disposables: vscode.Disposable[] = [];

  static show(context: vscode.ExtensionContext, store: TaskStore) {
    if (BoardPanel.current) { BoardPanel.current.panel.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('agenticPm.board', 'Agentic PM Board', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [],
    });
    panel.iconPath = new vscode.ThemeIcon('project');
    BoardPanel.current = new BoardPanel(panel, store);
  }

  private constructor(private panel: vscode.WebviewPanel, private store: TaskStore) {
    panel.webview.html = boardHtml(panel.webview.cspSource, nonce());
    this.disposables.push(
      store.onDidChange(() => this.push()),
      panel.webview.onDidReceiveMessage(m => this.onMessage(m)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  private push() {
    const tasks = this.store.tasks;
    const blocked: Record<string, string[]> = {};
    const gates: Record<string, Gate> = {};
    for (const t of tasks) {
      if (t.status === 'review') gates[t.id] = gate(t);
      if (TERMINAL.includes(t.status)) continue;
      const b = blockers(t, tasks);
      if (b.length) blocked[t.id] = b.map(x => x.title);
    }
    this.panel.webview.postMessage({
      type: 'tasks', tasks, blocked, gates,
      columns: COLUMNS.map(c => ({ id: c.id, label: c.label, statuses: c.statuses })),
    });
  }

  private async onMessage(m: any) {
    const task = m?.id ? this.store.get(String(m.id)) : undefined;
    switch (m?.type) {
      case 'ready': this.push(); break;
      case 'move': {
        const col = COLUMNS.find(c => c.id === m.column);
        if (task && col && !col.statuses.includes(task.status)) await this.store.setStatus(task.id, col.dropStatus as Status);
        this.push(); // the drop was optimistic: if the move was refused (e.g. Done gate), snap the card back
        break;
      }
      case 'open': if (task) await vscode.commands.executeCommand('agenticPm.editTaskDetails', { kind: 'task', task }); break;
      case 'actions': if (task) await vscode.commands.executeCommand('agenticPm.openTask', { kind: 'task', task }); break;
      case 'run': if (task) await vscode.commands.executeCommand('agenticPm.runAgent', { kind: 'task', task }); break;
      case 'runIsolated': if (task) await vscode.commands.executeCommand('agenticPm.runAgentIsolated', { kind: 'task', task }); break;
      case 'review': if (task) await vscode.commands.executeCommand('agenticPm.reviewTask', { kind: 'task', task }); break;
      case 'add': await vscode.commands.executeCommand('agenticPm.addTask'); break;
      case 'plan': await vscode.commands.executeCommand('agenticPm.planFromGoal'); break;
    }
  }

  private dispose() {
    BoardPanel.current = undefined;
    this.disposables.forEach(d => d.dispose());
  }
}

function nonce() {
  let s = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}
