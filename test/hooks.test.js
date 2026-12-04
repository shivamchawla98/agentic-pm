// M2: Claude Code hooks → live status, run records, protected-path blocking (PRD R10, R12, R16).
// Runs the exact hook command lines written to settings.json (curl + bearer header file) against the real server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

/** Async on purpose: the server runs in this process, so a sync exec would block it from answering. */
function sh(cmd, input) {
  return new Promise((resolve, reject) => {
    const p = spawn('sh', ['-c', cmd]);
    let out = '';
    p.stdout.on('data', d => out += d);
    p.on('close', code => code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)));
    p.stdin.end(input);
  });
}
const { Ledger } = require('../out/ledger.js');
const { startMcpServer } = require('../out/mcpServer.js');
const { writeAgentFiles } = require('../out/context.js');
const { handleHook, transcriptUsage, protectedReason, eventsFile } = require('../out/hooks.js');

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-hook-'));
  const ledger = new Ledger(path.join(root, '.agentic-pm', 'tasks.json'));
  await ledger.load();
  const t = await ledger.add({ title: 'Hooked', acceptanceCriteria: ['works'] });
  await ledger.update(t.id, { protectedPaths: ['tests/**'] });
  await ledger.addRun(t.id, { id: 'r1', agent: 'claude', cwd: root, startedAt: new Date().toISOString(), outcome: 'running' });
  await ledger.setStatus(t.id, 'running');
  const mcp = await startMcpServer(ledger, { onHook: (q, p) => handleHook({ ledger, root }, q, p) });
  const files = writeAgentFiles(root, ledger.get(t.id), ledger.tasks, mcp, 'r1');
  const settings = JSON.parse(fs.readFileSync(files.settingsFile, 'utf8'));
  /** Runs the hook command for `event` exactly as Claude Code would: payload on stdin, JSON on stdout. */
  const fire = async (event, payload = {}) => {
    const cmd = (settings.hooks[event][0].hooks.find(h => h.command.startsWith('curl')) ?? {}).command;
    const out = await sh(cmd, JSON.stringify({ hook_event_name: event, session_id: 'sess-1', transcript_path: path.join(root, 't.jsonl'), cwd: root, ...payload }));
    return JSON.parse(out);
  };
  return { root, ledger, id: t.id, mcp, files, settings, fire, status: () => ledger.get(t.id).status };
}

test('settings: hooks registered for every lifecycle event; token only in 0600 files', async () => {
  const s = await setup();
  try {
    assert.deepEqual(Object.keys(s.settings.hooks).sort(),
      ['Notification', 'PermissionRequest', 'PostToolUse', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    assert.equal(s.settings.hooks.PreToolUse[0].matcher, 'Edit|Write|MultiEdit|NotebookEdit');
    assert.match(s.settings.hooks.SessionStart[0].hooks[0].command, /^cat '.*context\.md'$/);
    assert.ok(!JSON.stringify(s.settings).includes(s.mcp.token), 'token not in settings / process list');
    assert.equal(fs.statSync(s.files.headersFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(s.files.mcpConfigFile).mode & 0o777, 0o600);
  } finally { await s.mcp.close(); }
});

test('PreToolUse: protected and bookkeeping paths are denied, others allowed', async () => {
  const s = await setup();
  try {
    const deny = await s.fire('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(s.root, 'tests/a.test.js') } });
    assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(deny.hookSpecificOutput.permissionDecisionReason, /tests\/a\.test\.js is protected .*"tests\/\*\*"/);
    const book = await s.fire('PreToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(s.root, '.agentic-pm/tasks.json') } });
    assert.match(book.hookSpecificOutput.permissionDecisionReason, /bookkeeping/);
    const rel = await s.fire('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'tests/x.js' } });
    assert.equal(rel.hookSpecificOutput.permissionDecision, 'deny', 'relative paths resolve against the run cwd');
    assert.deepEqual(await s.fire('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(s.root, 'src/a.js') } }), {});
    assert.ok(s.ledger.get(s.id).log.some(e => /Blocked Edit on a protected path/.test(e.text)));
    const events = fs.readFileSync(eventsFile(s.root, s.id, 'r1'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(events.filter(e => e.blocked).length, 3);
    assert.equal(s.ledger.get(s.id).runs[0].sessionId, 'sess-1', 'session id captured from the first event');
  } finally { await s.mcp.close(); }
});

test('status: permission/idle → needs_input, activity → running, Stop without review → needs_input', async () => {
  const s = await setup();
  try {
    await s.fire('Notification', { notification_type: 'auth_success', message: 'ok' });
    assert.equal(s.status(), 'running', 'non-blocking notifications ignored');
    await s.fire('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    assert.equal(s.status(), 'needs_input');
    assert.ok(s.ledger.get(s.id).log.some(e => /needs_input \(by claude\): Claude needs your permission/.test(e.text)));
    await s.fire('PostToolUse', { tool_name: 'Bash' });
    assert.equal(s.status(), 'running');
    await s.fire('PermissionRequest', { tool_name: 'Bash' });
    assert.equal(s.status(), 'needs_input');
    await s.fire('UserPromptSubmit', { prompt: 'yes go' });
    assert.equal(s.status(), 'running');
    await s.fire('Stop', {});
    assert.equal(s.status(), 'needs_input');
    assert.equal(s.ledger.get(s.id).runs[0].outcome, 'needs_input');
  } finally { await s.mcp.close(); }
});

test('review is sticky: Stop/idle after request_review do not move it', async () => {
  const s = await setup();
  try {
    await s.ledger.setStatus(s.id, 'review', 'claude');
    await s.fire('Stop', {});
    await s.fire('Notification', { notification_type: 'idle_prompt', message: 'waiting' });
    assert.equal(s.status(), 'review');
  } finally { await s.mcp.close(); }
});

test('SessionEnd: early exit → failed with tokens from the transcript; only the latest run drives status', async () => {
  const s = await setup();
  try {
    const line = (id, i, o) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: i, output_tokens: o, cache_read_input_tokens: 10 } } });
    fs.writeFileSync(path.join(s.root, 't.jsonl'), [line('m1', 5, 1), line('m1', 5, 7), line('m2', 3, 2), '{"type":"user"}', 'not json'].join('\n'));
    await s.fire('SessionEnd', { reason: 'prompt_input_exit' });
    const t = s.ledger.get(s.id);
    assert.equal(t.status, 'failed');
    assert.equal(t.runs[0].exitReason, 'prompt_input_exit');
    assert.equal(t.runs[0].outcome, 'failed');
    assert.ok(t.runs[0].endedAt);
    assert.deepEqual(t.runs[0].tokens, { input: 8, output: 9, cacheRead: 20, cacheWrite: 0 });

    await s.ledger.addRun(s.id, { id: 'r2', agent: 'claude', cwd: s.root, startedAt: new Date().toISOString(), outcome: 'running' });
    await s.ledger.setStatus(s.id, 'running');
    await handleHook({ ledger: s.ledger, root: s.root }, { task: s.id, run: 'r1' }, { hook_event_name: 'Stop' });
    await handleHook({ ledger: s.ledger, root: s.root }, { task: s.id, run: 'r1' }, { hook_event_name: 'SessionEnd', reason: 'other' });
    assert.equal(s.status(), 'running', 'an old session cannot move the newer attempt');
    assert.equal(s.ledger.get(s.id).runs[0].outcome, 'ended');
  } finally { await s.mcp.close(); }
});

test('server: hook route requires the token; unknown task is a no-op; hooks fail open when VS Code is gone', async () => {
  const s = await setup();
  const url = s.mcp.url.replace(/\/mcp$/, '/hook');
  const noAuth = await fetch(`${url}?task=${s.id}&run=r1`, { method: 'POST', body: '{}' });
  assert.equal(noAuth.status, 401);
  const unknown = await fetch(`${url}?task=nope&run=r1`, { method: 'POST', body: '{"hook_event_name":"Stop"}', headers: { Authorization: `Bearer ${s.mcp.token}` } });
  assert.deepEqual(await unknown.json(), {});
  await s.mcp.close();
  assert.deepEqual(await s.fire('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'tests/a.js' } }), {}, 'server down → {} (diff check at Verify is the backstop)');
});

test('protectedReason: notebook paths, paths outside the task are ignored', () => {
  const task = { id: 't', protectedPaths: ['*.ipynb'] };
  assert.match(protectedReason(task, '/w', '/root', { notebook_path: '/w/nb/a.ipynb' }), /protected/);
  assert.equal(protectedReason(task, '/w', '/root', { file_path: '/elsewhere/a.ipynb' }), undefined);
  assert.match(protectedReason(task, '/w', '/root', { file_path: '/root/.agentic-pm/tasks.json' }), /bookkeeping/, 'main ledger protected from worktree agents');
  // Agents report real paths; the run may have recorded a symlinked one (macOS /var → /private/var).
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-real-'));
  const link = real + '-link';
  fs.symlinkSync(real, link);
  const t2 = { id: 't', protectedPaths: ['test/**'] };
  assert.match(protectedReason(t2, link, link, { file_path: path.join(fs.realpathSync(real), 'test/a.test.js') }), /test\/a\.test\.js is protected/);
  assert.match(protectedReason(t2, real, real, { file_path: path.join(link, 'test/new/b.test.js') }), /protected/, 'symlinked target, file not created yet');
  assert.match(protectedReason(t2, link, link, { file_path: path.join(fs.realpathSync(real), '.agentic-pm/tasks.json') }), /bookkeeping/);
  assert.deepEqual(transcriptUsage(''), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});
