// Task details form webview HTML (PRD R1 "edited in a form view"). No `vscode` import; browser-tested.

export function taskFormHtml(cspSource: string, nonce: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family, system-ui); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground, #ccc); background: var(--vscode-editor-background, #1e1e1e); margin: 0; padding: 16px; }
  main { max-width: 860px; margin: 0 auto; }
  h1 { font-size: 1.2em; margin: 0 0 4px; }
  .sub { opacity: .7; margin-bottom: 14px; }
  fieldset { border: 1px solid var(--vscode-panel-border, rgba(127,127,127,.35)); border-radius: 6px; margin: 0 0 14px; padding: 10px 12px 12px; }
  legend { padding: 0 6px; font-weight: 600; }
  label { display: block; margin: 8px 0 3px; opacity: .85; }
  input[type=text], input[type=number], textarea, select {
    width: 100%; box-sizing: border-box; font: inherit; padding: 5px 7px; border-radius: 3px;
    background: var(--vscode-input-background, #3c3c3c); color: var(--vscode-input-foreground, #ccc);
    border: 1px solid var(--vscode-input-border, transparent); }
  textarea { min-height: 64px; resize: vertical; }
  .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
  .list .item { display: flex; gap: 6px; align-items: center; margin: 4px 0; }
  .list .item input[type=text] { flex: 1; }
  .list .item select { width: auto; }
  .pill { font-size: .8em; padding: 1px 6px; border-radius: 8px; background: var(--vscode-badge-background, #4d4d4d); color: var(--vscode-badge-foreground, #fff); }
  .deps { max-height: 180px; overflow: auto; }
  .deps label { display: flex; gap: 6px; align-items: center; margin: 3px 0; opacity: 1; }
  .memory li { margin: 4px 0; }
  .memory .meta { opacity: .6; font-size: .85em; }
  button { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); border: none; padding: 5px 12px; border-radius: 3px; cursor: pointer; font: inherit; }
  button.primary { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); }
  .bar { position: sticky; bottom: 0; background: var(--vscode-editor-background, #1e1e1e); padding: 10px 0; display: flex; gap: 8px; align-items: center; border-top: 1px solid var(--vscode-panel-border, rgba(127,127,127,.35)); }
  #msg { margin-left: auto; }
  #msg.err { color: var(--vscode-errorForeground, #f48771); }
  #msg.ok { color: var(--vscode-testing-iconPassed, #73c991); }
  .hint { opacity: .6; font-size: .85em; }
</style></head>
<body><main>
  <h1 id="h">Task</h1>
  <div class="sub" id="sub"></div>

  <fieldset><legend>Basics</legend>
    <label for="title">Title</label><input id="title" type="text">
    <label for="description">Description</label><textarea id="description"></textarea>
    <div class="row">
      <div><label for="status">Status</label><select id="status"></select></div>
      <div><label for="priority">Priority</label><select id="priority"><option>high</option><option>medium</option><option>low</option></select></div>
      <div><label for="owner">Owner (human)</label><input id="owner" type="text" placeholder="accountable person"></div>
      <div><label for="labels">Labels</label><input id="labels" type="text" placeholder="comma,separated"></div>
    </div>
  </fieldset>

  <fieldset><legend>Spec</legend>
    <label for="goal">Goal</label><textarea id="goal" placeholder="What must be true when this is done?"></textarea>
    <label>Acceptance criteria</label>
    <div class="list" id="criteria"></div>
    <button id="addCrit" type="button">+ Criterion</button>
    <label for="design">Design notes</label><textarea id="design"></textarea>
  </fieldset>

  <fieldset><legend>Dependencies</legend>
    <div class="hint">This task stays blocked until every checked task is Done or Cancelled.</div>
    <div class="deps" id="deps"></div>
  </fieldset>

  <fieldset><legend>Execution</legend>
    <div class="row">
      <div><label for="agent">Agent</label><select id="agent"><option value="">(default)</option><option value="claude">Claude Code</option><option value="codex">Codex</option><option value="acp">ACP agent</option><option value="manual">Manual (human)</option></select></div>
      <div><label for="model">Model</label><input id="model" type="text" placeholder="e.g. sonnet"></div>
      <div><label for="maxUsd">Budget (USD)</label><input id="maxUsd" type="number" min="0" step="0.5"></div>
      <div><label for="maxTurns">Max turns</label><input id="maxTurns" type="number" min="1" step="1"></div>
    </div>
    <label for="checks">Checks that must pass (one command per line)</label><textarea id="checks" placeholder="npm test"></textarea>
    <label for="protected">Protected paths the agent must not modify (one glob per line)</label><textarea id="protected" placeholder="tests/**"></textarea>
  </fieldset>

  <fieldset><legend>Memory</legend>
    <div class="hint">Decisions, constraints and failed approaches. Injected into every agent session for this task.</div>
    <ul class="memory" id="memory"></ul>
    <div class="list"><div class="item">
      <select id="memKind"><option>decision</option><option>constraint</option><option>failed-approach</option><option>note</option></select>
      <input id="memText" type="text" placeholder="Add a memory entry…">
      <button id="memAdd" type="button">Add</button>
    </div></div>
  </fieldset>

  <div class="bar">
    <button id="save" class="primary">Save</button>
    <button id="run" type="button">▶ Run agent</button>
    <button id="runIsolated" type="button">⑂ Run isolated</button>
    <button id="review" type="button">👁 Review</button>
    <span id="msg"></span>
  </div>
</main>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  let task = null, crit = [], dirty = false;
  const STATUSES = ['backlog','ready','running','needs_input','review','done','failed','cancelled'];
  $('status').innerHTML = STATUSES.map(s => '<option value="' + s + '">' + s.replace('_', ' ') + '</option>').join('');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const lines = s => s.split('\\n').map(x => x.trim()).filter(Boolean);
  const msg = (text, cls) => { $('msg').textContent = text; $('msg').className = cls || ''; };

  function renderCriteria() {
    $('criteria').innerHTML = '';
    crit.forEach((c, i) => {
      const row = document.createElement('div');
      row.className = 'item';
      row.innerHTML = '<span class="pill">' + esc(c.id) + '</span>' +
        '<input type="text" value="' + esc(c.text) + '">' +
        '<select><option value="reviewer">reviewer</option><option value="check">check</option><option value="agent-evidence">agent evidence</option></select>' +
        '<span class="pill" title="' + esc(c.evidence || '') + '">' + esc(c.status) + '</span>' +
        '<button type="button" title="Remove">✕</button>';
      row.querySelector('input').oninput = e => { c.text = e.target.value; dirty = true; };
      const sel = row.querySelector('select'); sel.value = c.verifiedBy; sel.onchange = e => { c.verifiedBy = e.target.value; dirty = true; };
      row.querySelector('button').onclick = () => { crit.splice(i, 1); dirty = true; renderCriteria(); };
      $('criteria').appendChild(row);
    });
  }

  function nextCritId() {
    let n = crit.length + 1;
    while (crit.some(c => c.id === 'ac' + n)) n++;
    return 'ac' + n;
  }

  function fill(data) {
    task = data.task;
    crit = JSON.parse(JSON.stringify(task.spec.acceptanceCriteria));
    $('h').textContent = task.title;
    $('sub').textContent = task.id + ' · created ' + task.createdAt.slice(0, 10) + (data.blockedBy.length ? ' · blocked by: ' + data.blockedBy.join(', ') : '');
    $('title').value = task.title;
    $('description').value = task.description || '';
    $('status').value = task.status;
    $('priority').value = task.priority;
    $('owner').value = task.owner || '';
    $('labels').value = (task.labels || []).join(', ');
    $('goal').value = task.spec.goal || '';
    $('design').value = task.spec.design || '';
    $('agent').value = (task.executor && task.executor.agent) || '';
    $('model').value = (task.executor && task.executor.model) || '';
    $('maxUsd').value = (task.budget && task.budget.maxUsd) ?? '';
    $('maxTurns').value = (task.budget && task.budget.maxTurns) ?? '';
    $('checks').value = (task.checks || []).join('\\n');
    $('protected').value = (task.protectedPaths || []).join('\\n');
    renderCriteria();
    $('deps').innerHTML = data.others.length ? data.others.map(o =>
      '<label><input type="checkbox" value="' + esc(o.id) + '"' + (task.dependsOn.includes(o.id) ? ' checked' : '') + '> ' +
      esc(o.title) + ' <span class="pill">' + esc(o.status) + '</span></label>').join('') : '<div class="hint">No other tasks.</div>';
    $('memory').innerHTML = task.memory.length ? task.memory.map(m =>
      '<li><span class="pill">' + esc(m.kind) + '</span> ' + esc(m.text) + ' <span class="meta">— ' + esc(m.author) + ', ' + esc(m.at.slice(0, 10)) + '</span></li>').join('')
      : '<li class="hint">No memory yet.</li>';
    dirty = false;
  }

  function collect() {
    const num = id => { const v = $(id).value.trim(); return v === '' ? undefined : Number(v); };
    const maxUsd = num('maxUsd'), maxTurns = num('maxTurns');
    return {
      id: task.id,
      status: $('status').value,
      dependsOn: [...document.querySelectorAll('#deps input:checked')].map(x => x.value),
      patch: {
        title: $('title').value.trim() || task.title,
        description: $('description').value.trim() || undefined,
        priority: $('priority').value,
        owner: $('owner').value.trim() || undefined,
        labels: $('labels').value.split(',').map(s => s.trim()).filter(Boolean),
        spec: {
          goal: $('goal').value.trim() || undefined,
          design: $('design').value.trim() || undefined,
          acceptanceCriteria: crit.filter(c => c.text.trim()).map(c => ({ ...c, text: c.text.trim() })),
        },
        executor: $('agent').value ? { agent: $('agent').value, model: $('model').value.trim() || undefined } : undefined,
        budget: maxUsd !== undefined || maxTurns !== undefined ? { maxUsd, maxTurns } : undefined,
        checks: lines($('checks').value),
        protectedPaths: lines($('protected').value),
      },
    };
  }

  document.querySelectorAll('input, textarea, select').forEach(el => el.addEventListener('input', () => { dirty = true; msg(''); }));
  $('addCrit').onclick = () => { crit.push({ id: nextCritId(), text: '', verifiedBy: 'reviewer', status: 'pending' }); dirty = true; renderCriteria(); };
  $('save').onclick = () => { msg('Saving…'); vscode.postMessage({ type: 'save', data: collect() }); };
  $('memAdd').onclick = () => {
    const text = $('memText').value.trim();
    if (!text) return;
    vscode.postMessage({ type: 'addMemory', id: task.id, kind: $('memKind').value, text });
    $('memText').value = '';
  };
  $('run').onclick = () => vscode.postMessage({ type: 'run', id: task.id, dirty });
  $('runIsolated').onclick = () => vscode.postMessage({ type: 'runIsolated', id: task.id, dirty });
  $('review').onclick = () => vscode.postMessage({ type: 'review', id: task.id });
  window.addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); $('save').click(); } });

  window.addEventListener('message', e => {
    const m = e.data;
    if (m.type === 'task') { if (!dirty || m.force) fill(m); else msg('Task changed elsewhere; save or reopen to refresh.', 'err'); }
    if (m.type === 'saved') { msg('Saved', 'ok'); }
    if (m.type === 'error') { msg(m.message, 'err'); }
    if (m.type === 'deleted') { msg('This task was deleted.', 'err'); $('save').disabled = true; }
  });
  vscode.postMessage({ type: 'ready' });
</script>
</body></html>`;
}
