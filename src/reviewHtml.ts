// Review panel webview HTML (PRD R11). No `vscode` import, so it runs in a headless browser test.

export function reviewHtml(cspSource: string, nonce: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family, system-ui); font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground, #ccc); background: var(--vscode-editor-background, #1e1e1e); padding: 16px 20px; margin: 0; max-width: 1100px; }
  h1 { font-size: 1.3em; margin: 0 0 4px; }
  h2 { font-size: .85em; text-transform: uppercase; letter-spacing: .05em; opacity: .75; margin: 22px 0 8px; }
  .sub { opacity: .75; margin-bottom: 12px; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 9px; background: var(--vscode-badge-background, #4d4d4d); color: var(--vscode-badge-foreground, #fff); font-size: .85em; margin-right: 6px; }
  button { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); border: none; padding: 5px 12px; border-radius: 3px; cursor: pointer; font: inherit; }
  button.primary { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); }
  button.danger { background: var(--vscode-inputValidation-errorBackground, #5a1d1d); }
  button:disabled { opacity: .5; cursor: default; }
  .link { background: none; padding: 0; color: var(--vscode-textLink-foreground, #3794ff); text-decoration: underline; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 12px 0; }
  .gate { border-radius: 6px; padding: 10px 14px; border: 1px solid; }
  .gate.ok { border-color: var(--vscode-testing-iconPassed, #73c991); }
  .gate.bad { border-color: var(--vscode-editorWarning-foreground, #cca700); }
  .gate ul { margin: 6px 0 0; padding-left: 18px; }
  .crit { display: grid; grid-template-columns: auto 1fr auto; gap: 4px 10px; align-items: start; padding: 6px 0; border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,.2)); }
  .crit .ev { grid-column: 2 / 4; opacity: .8; font-size: .92em; white-space: pre-wrap; }
  .met { color: var(--vscode-testing-iconPassed, #73c991); }
  .unmet { color: var(--vscode-testing-iconFailed, #f14c4c); }
  .muted { opacity: .7; font-weight: normal; font-size: .85em; }
  .pending { opacity: .6; }
  .check { margin: 4px 0; }
  .check summary { cursor: pointer; }
  pre { background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.1)); padding: 8px; overflow: auto; max-height: 420px; margin: 4px 0; font-family: var(--vscode-editor-font-family, monospace); font-size: .92em; }
  .diff .a { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
  .diff .d { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
  .diff .h { color: var(--vscode-textLink-foreground, #3794ff); }
  .files li.prot { color: var(--vscode-testing-iconFailed, #f14c4c); }
  table { border-collapse: collapse; width: 100%; }
  td, th { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,.2)); font-size: .92em; }
  textarea { width: 100%; box-sizing: border-box; min-height: 70px; background: var(--vscode-input-background, #3c3c3c); color: var(--vscode-input-foreground, #ccc); border: 1px solid var(--vscode-input-border, transparent); font: inherit; padding: 6px; }
  .form { display: none; margin: 8px 0; }
  .form.show { display: block; }
  #busy { opacity: .8; font-style: italic; }
  .stale { color: var(--vscode-editorWarning-foreground, #cca700); }
</style></head>
<body>
<div id="root"><p class="sub">Loading review…</p></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const post = m => vscode.postMessage(m);
  let D = null, busy = '', openForm = '';

  function diffHtml(diff) {
    return diff.split('\\n').map(l => {
      const cls = l.startsWith('+') && !l.startsWith('+++') ? 'a' : l.startsWith('-') && !l.startsWith('---') ? 'd' : l.startsWith('@@') || l.startsWith('diff ') ? 'h' : '';
      return cls ? '<span class="' + cls + '">' + esc(l) + '</span>' : esc(l);
    }).join('\\n');
  }

  const SOURCE = { reported: 'reported by the agent', otel: 'from Claude Code telemetry (live)', estimate: 'estimate: tokens × configured price' };
  function fmtTokens(t) { return t ? (t.input + t.cacheRead + t.cacheWrite).toLocaleString() + ' in / ' + t.output.toLocaleString() + ' out' : '—'; }
  function dur(a, b) { if (!a || !b) return ''; const s = Math.round((Date.parse(b) - Date.parse(a)) / 1000); return s < 120 ? s + 's' : Math.round(s / 60) + 'm'; }

  function render() {
    const root = document.getElementById('root');
    if (!D) return;
    // Keep typed feedback across live refreshes.
    const keep = Object.fromEntries(['changesText', 'rejectText'].map(id => [id, document.getElementById(id)?.value ?? '']));
    const t = D.task, g = D.gate, v = t.verification;
    const reasons = [...g.reasons];
    if (D.fresh === false && (t.checks.length || t.protectedPaths.length)) reasons.push('Files changed after the last verification: run Verify again');
    const ok = reasons.length === 0;
    const crit = t.spec.acceptanceCriteria;
    const anyMetUnconfirmed = crit.some(c => c.status === 'met' && !c.confirmed);
    const outputs = Object.fromEntries((D.outputs || []).map(o => [o.command, o.output]));
    const h = [];
    h.push('<h1>' + esc(t.title) + '</h1>');
    h.push('<div class="sub"><span class="pill" id="status">' + esc(t.status) + '</span>' +
      (t.branch ? '⎇ ' + esc(t.branch) + ' · ' : '') + (D.isolated ? 'isolated worktree · ' : 'workspace folder · ') +
      (t.owner ? 'owner ' + esc(t.owner) + ' · ' : '') + (t.executor ? esc(t.executor.agent) + (t.executor.model ? ' / ' + esc(t.executor.model) : '') : '') +
      ' · <button class="link" data-m="openDetails">details</button> · <button class="link" data-m="refresh">refresh</button></div>');

    h.push('<div class="gate ' + (ok ? 'ok' : 'bad') + '" id="gate">' +
      (ok ? (g.required ? '✅ <b>Ready to accept.</b> Checks pass, protected files untouched, criteria confirmed.' : '✅ <b>No evidence required</b> (no checks, protected paths or criteria).')
          : '⚠ <b>Not ready for Done</b><ul>' + reasons.map(r => '<li>' + esc(r) + '</li>').join('') + '</ul>') +
      (t.doneOverride ? '<div>Override by ' + esc(t.doneOverride.by) + ': ' + esc(t.doneOverride.reason) + '</div>' : '') + '</div>');

    const isDone = t.status === 'done';
    h.push('<div class="bar">' +
      ((t.checks.length || t.protectedPaths.length) ? '<button id="verify" data-m="verify">▶ Verify</button>' : '') +
      '<button id="accept" class="primary" data-m="accept"' + (isDone ? ' disabled' : '') + '>' + (D.isolated && t.branch ? '✓ Accept & merge' : '✓ Accept') + (ok ? '' : '…') + '</button>' +
      '<button id="changes" data-f="changes"' + (isDone ? ' disabled' : '') + '>↻ Request changes</button>' +
      '<button id="reject" class="danger" data-f="reject"' + (isDone ? ' disabled' : '') + '>✕ Reject</button>' +
      '<span id="busy">' + esc(busy) + '</span></div>');
    h.push('<div class="form' + (openForm === 'changes' ? ' show' : '') + '" id="changesForm"><textarea id="changesText" placeholder="What should the agent change? This is saved to task memory and sent to the agent (its session is resumed)."></textarea>' +
      '<div class="bar"><button class="primary" id="changesSend">Send to agent</button><button data-f="">Cancel</button></div></div>');
    h.push('<div class="form' + (openForm === 'reject' ? ' show' : '') + '" id="rejectForm"><textarea id="rejectText" placeholder="Why is this attempt rejected? Saved as a failed approach so the next run avoids it. The branch is kept."></textarea>' +
      '<div class="bar"><button class="danger" id="rejectSend">Reject attempt</button><button data-f="">Cancel</button></div></div>');

    if (t.spec.goal) h.push('<h2>Goal</h2><div>' + esc(t.spec.goal) + '</div>');
    h.push('<h2>Acceptance criteria</h2>');
    if (!crit.length) h.push('<div class="pending">None defined.</div>');
    for (const c of crit) {
      h.push('<div class="crit" data-crit="' + esc(c.id) + '"><span class="' + c.status + '">' + (c.status === 'met' ? '✓' : c.status === 'unmet' ? '✗' : '○') + '</span>' +
        '<span><b>' + esc(c.id) + '</b> ' + esc(c.text) + ' <span class="pending">(' + esc(c.verifiedBy) + ')</span></span>' +
        '<label><input type="checkbox" data-confirm="' + esc(c.id) + '"' + (c.confirmed ? ' checked' : '') + '> confirmed</label>' +
        (c.evidence ? '<div class="ev">Agent evidence: ' + esc(c.evidence) + '</div>' : '') + '</div>');
    }
    if (anyMetUnconfirmed) h.push('<div class="bar"><button id="confirmAll" data-m="confirmAll">Confirm all reported as met</button></div>');

    h.push('<h2>Checks</h2>');
    if (!t.checks.length) h.push('<div class="pending">No checks defined (add them in details).</div>');
    else if (!v) h.push('<div class="pending">Not run yet.</div>');
    else {
      h.push('<div class="pending">Run ' + esc(new Date(v.at).toLocaleString()) + ' by ' + esc(v.by) + (D.fresh === false ? ' · <span class="stale">files changed since</span>' : '') + '</div>');
      for (const c of v.checks) {
        h.push('<details class="check"><summary class="' + (c.passed ? 'met' : 'unmet') + '">' + (c.passed ? '✓' : '✗') + ' <code>' + esc(c.command) + '</code> · ' +
          (c.timedOut ? 'timed out' : 'exit ' + c.exitCode) + ' · ' + (c.durationMs / 1000).toFixed(1) + 's</summary><pre>' + esc(outputs[c.command] ?? '(output not available)') + '</pre></details>');
      }
    }

    h.push('<h2>Changed files (' + D.changed.length + ')</h2>');
    if (t.protectedPaths.length) h.push('<div class="pending">Protected: ' + t.protectedPaths.map(p => '<code>' + esc(p) + '</code>').join(', ') + '</div>');
    h.push('<ul class="files">' + D.changed.map(f => '<li class="' + (f.protected ? 'prot' : '') + '"><button class="link" data-file="' + esc(f.path) + '">' + esc(f.path) + '</button>' + (f.protected ? ' — protected!' : '') + '</li>').join('') + '</ul>');

    h.push('<h2>Diff <button class="link" data-m="openDiff">open in editor</button></h2>');
    h.push(D.diff ? '<pre class="diff" id="diff">' + diffHtml(D.diff) + '</pre>' + (D.diffTruncated ? '<div class="pending">Truncated: open in editor for the full diff.</div>' : '')
                  : '<div class="pending">No tracked-file changes since ' + esc(String(D.base).slice(0, 10)) + (D.changed.length ? ' (new files are listed above)' : '') + '.</div>');

    const spent = t.runs.reduce((a, r) => a + (typeof r.costUsd === 'number' ? r.costUsd : 0), 0);
    const anyEst = t.runs.some(r => r.costSource === 'estimate');
    const noCost = t.runs.filter(r => typeof r.costUsd !== 'number' && r.tokens).length;
    const max = t.budget && t.budget.maxUsd;
    h.push('<h2>Runs (' + t.runs.length + ')' + (t.runs.length ? ' <span class="muted" id="spend">· ' + (anyEst ? '~' : '') + '$' + spent.toFixed(2) + ' total' + (max ? ' of $' + max + ' budget' : '') +
      (noCost ? ' · ' + noCost + ' run(s) without a cost (set agenticPm.prices to estimate)' : '') + '</span>' : '') + '</h2>');
    if (t.runs.length) {
      h.push('<table id="runs"><tr><th>Started</th><th>Agent</th><th>Outcome</th><th>Duration</th><th>Tokens</th><th>Cost</th><th></th></tr>' +
        [...t.runs].reverse().map(r => '<tr><td>' + esc(new Date(r.startedAt).toLocaleString()) + '</td><td>' + esc(r.agent + (r.model ? ' / ' + r.model : '')) + '</td>' +
          '<td>' + esc(r.outcome + (r.exitReason ? ' (' + r.exitReason + ')' : '')) + '</td><td>' + dur(r.startedAt, r.endedAt) + '</td><td>' + fmtTokens(r.tokens) + '</td>' +
          '<td title="' + esc(SOURCE[r.costSource] || '') + '">' + (typeof r.costUsd === 'number' ? (r.costSource === 'estimate' ? '~' : '') + '$' + r.costUsd.toFixed(2) : '—') + '</td>' +
          '<td>' + (r.transcriptPath ? '<button class="link" data-transcript="' + esc(r.id) + '">transcript</button>' : '') + '</td></tr>').join('') + '</table>');
    } else h.push('<div class="pending">No agent runs yet.</div>');

    h.push('<h2>Recent activity</h2><ul>' + t.log.slice(-12).reverse().map(e => '<li><span class="pending">' + esc(String(e.at).slice(5, 16).replace('T', ' ')) + '</span> ' + esc(e.text) + '</li>').join('') + '</ul>');
    root.innerHTML = h.join('');
    for (const [id, val] of Object.entries(keep)) { const el = document.getElementById(id); if (el) el.value = val; }
    if (busy) document.querySelectorAll('.bar button').forEach(x => x.disabled = true);
    bind();
  }

  function bind() {
    document.querySelectorAll('[data-m]').forEach(b => b.onclick = () => post({ type: b.dataset.m }));
    document.querySelectorAll('[data-f]').forEach(b => b.onclick = () => { openForm = openForm === b.dataset.f ? '' : b.dataset.f; render(); });
    document.querySelectorAll('[data-file]').forEach(b => b.onclick = () => post({ type: 'openFile', path: b.dataset.file }));
    document.querySelectorAll('[data-transcript]').forEach(b => b.onclick = () => post({ type: 'openTranscript', runId: b.dataset.transcript }));
    document.querySelectorAll('[data-confirm]').forEach(c => c.onchange = () => post({ type: 'confirm', id: c.dataset.confirm, confirmed: c.checked }));
    const cs = document.getElementById('changesSend');
    if (cs) cs.onclick = () => { const v = document.getElementById('changesText').value.trim(); if (v) { document.getElementById('changesText').value = ''; openForm = ''; post({ type: 'requestChanges', text: v }); } };
    const rs = document.getElementById('rejectSend');
    if (rs) rs.onclick = () => { const v = document.getElementById('rejectText').value.trim(); if (v) { document.getElementById('rejectText').value = ''; openForm = ''; post({ type: 'reject', reason: v }); } };
  }

  window.addEventListener('message', e => {
    const m = e.data;
    if (m.type === 'review') { D = m.data; render(); }
    else if (m.type === 'busy') { busy = m.label; render(); }
    else if (m.type === 'deleted') document.getElementById('root').innerHTML = '<p>This task was deleted.</p>';
  });
  post({ type: 'ready' });
</script>
</body></html>`;
}
