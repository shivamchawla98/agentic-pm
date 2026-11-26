import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Status } from './types';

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
    panel.webview.html = html(panel.webview.cspSource, nonce());
    this.disposables.push(
      store.onDidChange(() => this.push()),
      panel.webview.onDidReceiveMessage(m => this.onMessage(m)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  private push() {
    this.panel.webview.postMessage({ type: 'tasks', tasks: this.store.tasks });
  }

  private async onMessage(m: any) {
    const task = m?.id ? this.store.get(String(m.id)) : undefined;
    switch (m?.type) {
      case 'ready': this.push(); break;
      case 'move':
        if (task && ['todo', 'doing', 'done'].includes(m.status)) await this.store.setStatus(task.id, m.status as Status);
        break;
      case 'open': if (task) await vscode.commands.executeCommand('agenticPm.openTask', { kind: 'task', task }); break;
      case 'run': if (task) await vscode.commands.executeCommand('agenticPm.runAgent', { kind: 'task', task }); break;
      case 'runIsolated': if (task) await vscode.commands.executeCommand('agenticPm.runAgentIsolated', { kind: 'task', task }); break;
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

function html(cspSource: string, n: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 12px; margin: 0; }
  header { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
  header h1 { font-size: 1.1em; margin: 0 auto 0 0; font-weight: 600; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 4px 10px; border-radius: 3px; cursor: pointer; font: inherit; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:hover { filter: brightness(1.15); }
  .board { display: grid; grid-template-columns: repeat(3, minmax(200px, 1fr)); gap: 12px; align-items: start; }
  .col { background: var(--vscode-sideBar-background, rgba(127,127,127,.08)); border: 1px solid var(--vscode-panel-border, transparent); border-radius: 6px; padding: 8px; min-height: 120px; }
  .col.over { outline: 2px dashed var(--vscode-focusBorder); }
  .col h2 { font-size: .85em; text-transform: uppercase; letter-spacing: .04em; opacity: .8; margin: 2px 4px 8px; display: flex; justify-content: space-between; }
  .card { background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border, rgba(127,127,127,.3)); border-left: 3px solid var(--vscode-charts-blue); border-radius: 4px; padding: 8px; margin-bottom: 8px; cursor: grab; }
  .card.high { border-left-color: var(--vscode-charts-red); }
  .card.low { border-left-color: var(--vscode-charts-green); }
  .card.dragging { opacity: .4; }
  .card .title { font-weight: 500; margin-bottom: 4px; word-break: break-word; }
  .card .desc { opacity: .75; font-size: .9em; margin-bottom: 6px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .meta { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .tag { font-size: .8em; padding: 1px 6px; border-radius: 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .actions { margin-left: auto; display: flex; gap: 4px; }
  .actions button { padding: 1px 6px; }
  .empty { opacity: .5; font-style: italic; padding: 8px 4px; }
  @media (max-width: 640px) { .board { grid-template-columns: 1fr; } }
</style></head>
<body>
<header>
  <h1>Agentic PM Board</h1>
  <button id="plan">✨ Plan from goal</button>
  <button id="add" class="primary">+ Add task</button>
</header>
<div class="board" id="board"></div>
<script nonce="${n}">
  const vscode = acquireVsCodeApi();
  const COLS = [['todo','Todo'],['doing','Doing'],['done','Done']];
  const RANK = { high: 0, medium: 1, low: 2 };
  const board = document.getElementById('board');
  let dragId = null;

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  function render(tasks) {
    board.innerHTML = '';
    for (const [status, label] of COLS) {
      const items = tasks.filter(t => t.status === status).sort((a, b) => RANK[a.priority] - RANK[b.priority]);
      const col = document.createElement('section');
      col.className = 'col';
      col.dataset.status = status;
      col.innerHTML = '<h2><span>' + label + '</span><span>' + items.length + '</span></h2>' +
        (items.length ? '' : '<div class="empty">Drop tasks here</div>');
      for (const t of items) col.appendChild(card(t));
      col.addEventListener('dragover', e => { e.preventDefault(); col.classList.add('over'); });
      col.addEventListener('dragleave', () => col.classList.remove('over'));
      col.addEventListener('drop', e => {
        e.preventDefault(); col.classList.remove('over');
        if (dragId) vscode.postMessage({ type: 'move', id: dragId, status });
      });
      board.appendChild(col);
    }
  }

  function card(t) {
    const el = document.createElement('div');
    el.className = 'card ' + t.priority;
    el.draggable = true;
    const tags = [];
    if (t.priority !== 'medium') tags.push(t.priority);
    if (t.source && t.source.type === 'github') tags.push('#' + t.source.number);
    if (t.source && t.source.type === 'todo') tags.push('TODO');
    if (t.source && t.source.type === 'external') tags.push(t.source.provider);
    if (t.branch) tags.push('⎇ ' + t.branch);
    if (t.worktree) tags.push('isolated');
    el.innerHTML =
      '<div class="title">' + esc(t.title) + '</div>' +
      (t.description ? '<div class="desc">' + esc(t.description) + '</div>' : '') +
      '<div class="meta">' + tags.map(x => '<span class="tag">' + esc(x) + '</span>').join('') +
      '<span class="actions">' +
        (t.status !== 'done' ? '<button data-a="run" title="Run agent here">▶</button><button data-a="runIsolated" title="Run agent in isolated worktree">⑂</button>' : '') +
        '<button data-a="open" title="All actions">⋯</button>' +
      '</span></div>';
    el.addEventListener('dragstart', () => { dragId = t.id; el.classList.add('dragging'); });
    el.addEventListener('dragend', () => { dragId = null; el.classList.remove('dragging'); });
    el.addEventListener('dblclick', () => vscode.postMessage({ type: 'open', id: t.id }));
    el.querySelectorAll('button[data-a]').forEach(b => b.addEventListener('click', e => {
      e.stopPropagation(); vscode.postMessage({ type: b.dataset.a, id: t.id });
    }));
    return el;
  }

  document.getElementById('add').onclick = () => vscode.postMessage({ type: 'add' });
  document.getElementById('plan').onclick = () => vscode.postMessage({ type: 'plan' });
  window.addEventListener('message', e => { if (e.data.type === 'tasks') render(e.data.tasks); });
  vscode.postMessage({ type: 'ready' });
</script>
</body></html>`;
}
