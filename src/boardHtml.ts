// Board webview HTML. No `vscode` import, so it can be loaded in a headless browser test.
//
// Dragging uses pointer events, not HTML5 drag-and-drop: VS Code's webview host intercepts
// native drag events and Electron on macOS cancels drags that carry no data, so native DnD is
// unreliable inside webviews. Pointer events track the mouse directly and always work.

export function boardHtml(cspSource: string, nonce: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family, system-ui); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground, #ccc); background: var(--vscode-editor-background, #1e1e1e); padding: 12px; margin: 0; }
  header { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
  header h1 { font-size: 1.1em; margin: 0 auto 0 0; font-weight: 600; }
  button { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); border: none; padding: 4px 10px; border-radius: 3px; cursor: pointer; font: inherit; }
  button.primary { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); }
  button:hover { filter: brightness(1.15); }
  .board { display: grid; grid-template-columns: repeat(3, minmax(200px, 1fr)); gap: 12px; align-items: stretch; }
  .col { background: var(--vscode-sideBar-background, rgba(127,127,127,.08)); border: 1px solid var(--vscode-panel-border, transparent); border-radius: 6px; padding: 8px; min-height: 160px; }
  .col.over { outline: 2px dashed var(--vscode-focusBorder, #007fd4); outline-offset: -2px; }
  .col h2 { font-size: .85em; text-transform: uppercase; letter-spacing: .04em; opacity: .8; margin: 2px 4px 8px; display: flex; justify-content: space-between; }
  .card { background: var(--vscode-editor-background, #1e1e1e); border: 1px solid var(--vscode-panel-border, rgba(127,127,127,.3)); border-left: 3px solid var(--vscode-charts-blue, #3794ff); border-radius: 4px; padding: 8px; margin-bottom: 8px; cursor: grab; user-select: none; touch-action: none; }
  .card.high { border-left-color: var(--vscode-charts-red, #f14c4c); }
  .card.low { border-left-color: var(--vscode-charts-green, #89d185); }
  .card.dragging { opacity: .35; }
  .card.blocked { opacity: .7; border-style: dashed; }
  .board { overflow-x: auto; }
  .ghost { position: fixed; pointer-events: none; z-index: 1000; opacity: .9; box-shadow: 0 6px 18px rgba(0,0,0,.35); cursor: grabbing; margin: 0; }
  body.is-dragging, body.is-dragging * { cursor: grabbing !important; }
  .card .title { font-weight: 500; margin-bottom: 4px; word-break: break-word; }
  .card .desc { opacity: .75; font-size: .9em; margin-bottom: 6px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .meta { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .tag { font-size: .8em; padding: 1px 6px; border-radius: 8px; background: var(--vscode-badge-background, #4d4d4d); color: var(--vscode-badge-foreground, #fff); }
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
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  let COLS = [];     // [{ id, label, statuses }] sent by the host
  let ORDER = [];
  let BLOCKED = {};  // task id -> [blocking task titles]
  let GATES = {};    // task id -> { ok, required, reasons } (evidence gate for Done)
  const RANK = { high: 0, medium: 1, low: 2 };
  const board = document.getElementById('board');
  let drag = null;          // active pointer drag
  let pendingTasks = null;  // updates that arrive mid-drag are applied after drop

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const move = (id, column) => vscode.postMessage({ type: 'move', id, column });

  function render(tasks) {
    board.innerHTML = '';
    board.style.gridTemplateColumns = 'repeat(' + COLS.length + ', minmax(170px, 1fr))';
    for (const c of COLS) {
      const items = tasks.filter(t => c.statuses.includes(t.status))
        .sort((a, b) => RANK[a.priority] - RANK[b.priority] || String(a.createdAt).localeCompare(String(b.createdAt)));
      const col = document.createElement('section');
      col.className = 'col';
      col.dataset.status = c.id;
      col.innerHTML = '<h2><span>' + esc(c.label) + '</span><span>' + items.length + '</span></h2>' +
        (items.length ? '' : '<div class="empty">Drag tasks here</div>');
      for (const t of items) col.appendChild(card(t, c.id));
      board.appendChild(col);
    }
  }

  function card(t, colId) {
    const el = document.createElement('div');
    const blocked = BLOCKED[t.id] || [];
    el.className = 'card ' + t.priority + (blocked.length ? ' blocked' : '');
    el.dataset.id = t.id;
    el.dataset.status = colId;
    const i = ORDER.indexOf(colId);
    const tags = [];
    if (blocked.length) tags.push('🔒 blocked by ' + blocked.length);
    if (t.status === 'needs_input') tags.push('🔔 needs input');
    if (t.status === 'failed' || t.status === 'cancelled') tags.push(t.status);
    const ac = (t.spec && t.spec.acceptanceCriteria) || [];
    if (ac.length) tags.push('✓ ' + ac.filter(c => c.status === 'met').length + '/' + ac.length);
    const g = GATES[t.id];
    if (t.status === 'review' && g && g.required) tags.push(g.ok ? '✅ ready to accept' : '⚠ ' + g.reasons.length + ' to resolve');
    if (t.doneOverride) tags.push('override');
    const runs = t.runs || [];
    const spent = runs.reduce((a, r) => a + (typeof r.costUsd === 'number' ? r.costUsd : 0), 0);
    const est = runs.some(r => r.costSource === 'estimate');
    const max = t.budget && t.budget.maxUsd;
    if (runs.some(r => typeof r.costUsd === 'number') || max) tags.push((est ? '~' : '') + '$' + spent.toFixed(2) + (max ? ' / $' + max : '') + (max && spent >= max ? ' ⛔' : ''));
    if (t.priority !== 'medium') tags.push(t.priority);
    if (t.source && t.source.type === 'github') tags.push('#' + t.source.number);
    if (t.source && t.source.type === 'todo') tags.push('TODO');
    if (t.source && t.source.type === 'spec') tags.push(t.source.format + ' ' + t.source.ref);
    if (t.sync && t.sync.link) tags.push(t.sync.link.number ? '#' + t.sync.link.number : 'linked');
    if (t.sync && t.sync.conflicts && t.sync.conflicts.length) tags.push('⚠ sync conflict');
    if (t.prUrl) tags.push('PR');
    if (t.source && t.source.type === 'external') tags.push(t.source.provider);
    if (t.branch) tags.push('⎇ ' + t.branch);
    if (t.worktree) tags.push('isolated');
    el.innerHTML =
      '<div class="title">' + esc(t.title) + '</div>' +
      (t.description ? '<div class="desc">' + esc(t.description) + '</div>' : '') +
      '<div class="meta">' + tags.map(x => '<span class="tag">' + esc(x) + '</span>').join('') +
      '<span class="actions">' +
        (i > 0 ? '<button data-a="left" title="Move to ' + ORDER[i - 1] + '">←</button>' : '') +
        (i < ORDER.length - 1 ? '<button data-a="right" title="Move to ' + ORDER[i + 1] + '">→</button>' : '') +
        (['backlog', 'ready', 'failed'].includes(t.status) ? '<button data-a="run" title="Run agent here">▶</button><button data-a="runIsolated" title="Run agent in isolated worktree">⑂</button>' : '') +
        ((t.runs && t.runs.length) || t.status === 'review' ? '<button data-a="review" title="Review: diff, checks, criteria">👁</button>' : '') +
        '<button data-a="open" title="Open task details">✎</button><button data-a="actions" title="All actions">⋯</button>' +
      '</span></div>';

    el.querySelectorAll('button[data-a]').forEach(b => b.addEventListener('click', e => {
      e.stopPropagation();
      const a = b.dataset.a;
      if (a === 'left') move(t.id, ORDER[i - 1]);
      else if (a === 'right') move(t.id, ORDER[i + 1]);
      else vscode.postMessage({ type: a, id: t.id });
    }));
    el.addEventListener('dblclick', () => vscode.postMessage({ type: 'open', id: t.id }));
    el.addEventListener('pointerdown', e => startDrag(e, el));
    return el;
  }

  // ---------- pointer-based drag ----------
  function startDrag(e, el) {
    if (e.button !== 0 || e.target.closest('button')) return;
    const r = el.getBoundingClientRect();
    drag = { el, id: el.dataset.id, from: el.dataset.status, x0: e.clientX, y0: e.clientY,
             dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, started: false, over: null };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cancelDrag);
  }

  function colAt(x, y) {
    const hit = document.elementFromPoint(x, y);
    return hit ? hit.closest('.col') : null;
  }

  function onMove(e) {
    if (!drag) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 5) return; // ignore tiny moves = clicks
      drag.started = true;
      drag.ghost = drag.el.cloneNode(true);
      drag.ghost.classList.add('ghost');
      drag.ghost.style.width = drag.w + 'px';
      document.body.appendChild(drag.ghost);
      drag.el.classList.add('dragging');
      document.body.classList.add('is-dragging');
    }
    e.preventDefault();
    drag.ghost.style.left = (e.clientX - drag.dx) + 'px';
    drag.ghost.style.top = (e.clientY - drag.dy) + 'px';
    const col = colAt(e.clientX, e.clientY);
    if (col !== drag.over) {
      if (drag.over) drag.over.classList.remove('over');
      if (col) col.classList.add('over');
      drag.over = col;
    }
  }

  function onUp(e) {
    if (!drag) return;
    const d = drag;
    const col = d.started ? colAt(e.clientX, e.clientY) : null;
    cancelDrag();
    if (col && col.dataset.status !== d.from) {
      // Optimistic: show the card in its new column right away; the host confirms via a 'tasks' message.
      col.querySelector('.empty')?.remove();
      col.appendChild(d.el);
      move(d.id, col.dataset.status);
    }
  }

  function cancelDrag() {
    if (!drag) return;
    drag.ghost?.remove();
    drag.el.classList.remove('dragging');
    drag.over?.classList.remove('over');
    document.body.classList.remove('is-dragging');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', cancelDrag);
    drag = null;
    if (pendingTasks) { const t = pendingTasks; pendingTasks = null; render(t); }
  }

  document.getElementById('add').onclick = () => vscode.postMessage({ type: 'add' });
  document.getElementById('plan').onclick = () => vscode.postMessage({ type: 'plan' });
  window.addEventListener('message', e => {
    if (e.data.type !== 'tasks') return;
    COLS = e.data.columns || COLS;
    ORDER = COLS.map(c => c.id);
    BLOCKED = e.data.blocked || {};
    GATES = e.data.gates || {};
    if (drag) pendingTasks = e.data.tasks; else render(e.data.tasks);
  });
  vscode.postMessage({ type: 'ready' });
</script>
</body></html>`;
}
