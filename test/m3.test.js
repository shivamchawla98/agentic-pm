// M3: agent adapters (PRD R4), per-task environments (R5), cost and budgets (R17).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { Ledger } = require('../out/ledger.js');
const { startMcpServer } = require('../out/mcpServer.js');
const agents = require('../out/agents.js');
const { startAcp, defaultPermission } = require('../out/acp.js');
const { RunTracker, startLineAgent } = require('../out/runner.js');
const env = require('../out/env.js');
const cost = require('../out/cost.js');
const { normalizeTask } = require('../out/schema.js');
const ev = require('../out/evidence.js');

const FIX = path.join(__dirname, 'fixtures');
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString();

async function ledgerWithRun(agent, extra = {}) {
  const root = tmp('apm-m3-');
  const ledger = new Ledger(path.join(root, '.agentic-pm', 'tasks.json'));
  await ledger.load();
  const t = await ledger.add({ title: 'Fix sum' });
  if (extra.budget) await ledger.update(t.id, { budget: extra.budget });
  await ledger.addRun(t.id, { id: 'r1', agent, cwd: root, startedAt: new Date().toISOString(), outcome: 'running', model: extra.model });
  await ledger.setStatus(t.id, 'running');
  fs.mkdirSync(path.join(root, '.agentic-pm', 'runs', t.id), { recursive: true });
  return { root, ledger, id: t.id, run: () => ledger.get(t.id).runs[0], status: () => ledger.get(t.id).status };
}

// ---------- adapters: argv and event parsing ----------

test('claudeArgs: interactive keeps the prompt last; headless adds stream-json, budget and turns', () => {
  const base = { model: 'sonnet', mcpConfigFile: '/m.json', settingsFile: '/s.json', prompt: 'go' };
  const i = agents.claudeArgs(base);
  assert.deepEqual(i, ['--model', 'sonnet', '--mcp-config', '/m.json', '--settings', '/s.json', '--allowedTools', 'mcp__agentic-pm', '--', 'go']);
  const h = agents.claudeArgs({ ...base, headless: true, resume: 's1', maxBudgetUsd: 0.333, maxTurns: 7, permissionMode: 'acceptEdits', allowedTools: ['Bash(npm test:*)'] });
  assert.deepEqual(h.slice(-3), ['-p', '--', 'go']);
  for (const [flag, val] of [['--resume', 's1'], ['--output-format', 'stream-json'], ['--max-budget-usd', '0.33'], ['--max-turns', '7'], ['--permission-mode', 'acceptEdits']]) {
    assert.equal(h[h.indexOf(flag) + 1], val, flag);
  }
  assert.ok(h.includes('--verbose') && h.includes('Bash(npm test:*)'));
});

test('codexArgs: MCP via -c overrides with the token in an env var; worktree git dir writable; resume', () => {
  const a = agents.codexArgs({ cwd: '/wt', mcpUrl: 'http://127.0.0.1:9/mcp', prompt: 'do it', headless: true, addDirs: ['/repo/.git'], model: 'gpt-5.5' });
  assert.deepEqual(a.slice(0, 2), ['exec', '--json']);
  assert.equal(a.at(-1), 'do it');
  assert.ok(a.includes('mcp_servers.agentic-pm.url="http://127.0.0.1:9/mcp"'));
  assert.ok(a.includes(`mcp_servers.agentic-pm.bearer_token_env_var="${agents.CODEX_TOKEN_ENV}"`));
  assert.ok(!a.join(' ').includes('Bearer'), 'no token on the command line');
  assert.equal(a[a.indexOf('--add-dir') + 1], '/repo/.git');
  assert.equal(a[a.indexOf('-s') + 1], 'workspace-write');
  const r = agents.codexArgs({ cwd: '/wt', mcpUrl: 'u', prompt: 'fix', headless: true, resume: 'th-1' });
  assert.deepEqual(r.slice(-3), ['resume', 'th-1', 'fix']);
  const i = agents.codexArgs({ cwd: '/wt', mcpUrl: 'u', prompt: 'p' });
  assert.equal(i[0], '-C');
  assert.equal(i[i.indexOf('-a') + 1], 'on-request');
});

test('parsers map Claude stream-json and Codex JSONL into the normalized event model', () => {
  const c = l => agents.parseClaudeLine(JSON.stringify(l));
  assert.deepEqual(c({ type: 'system', subtype: 'init', session_id: 's', model: 'm' }), [{ kind: 'session', sessionId: 's', model: 'm' }]);
  assert.deepEqual(c({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }), [{ kind: 'tool', name: 'Bash', detail: 'npm test' }]);
  const end = c({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 1.5, num_turns: 3, usage: { input_tokens: 1, output_tokens: 2 } })[0];
  assert.equal(end.kind, 'end'); assert.equal(end.ok, false); assert.equal(end.costUsd, 1.5); assert.equal(end.turns, 3);
  assert.equal(c({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.5 } } } })[0].quota.windows[0].name, 'seven_day');

  const x = l => agents.parseCodexLine(JSON.stringify(l));
  assert.deepEqual(x({ type: 'thread.started', thread_id: 't' }), [{ kind: 'session', sessionId: 't' }]);
  assert.deepEqual(x({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } }),
    [{ kind: 'usage', tokens: { input: 60, cacheRead: 40, output: 5 } }], 'cached input is not double counted');
  assert.equal(x({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 1 } })[0].ok, false);
  assert.equal(x({ type: 'turn.failed', error: { message: 'boom' } })[0].fatal, true);
  assert.equal(x({ type: 'error', message: 'Reconnecting... 1/5' })[0].fatal, undefined, 'reconnects are not fatal');
  assert.deepEqual(agents.parseCodexLine('not json'), [{ kind: 'text', text: 'not json' }]);
});

// ---------- headless runs with fake agents ----------

test('Codex headless: session, tokens, estimated cost, transcript events; clean exit without review → needs input', async () => {
  const s = await ledgerWithRun('codex', { model: 'gpt-5.5' });
  const tracker = new RunTracker({ ledger: s.ledger, root: s.root, taskId: s.id, runId: 'r1', agent: 'codex', model: 'gpt-5.5', prices: { 'gpt-5': { input: 1, output: 10, cachedInput: 0.1 } } });
  const texts = [];
  const p = startLineAgent({ bin: process.execPath, args: [path.join(FIX, 'fake-codex.js'), 'a', 'b'], cwd: s.root, env: { PORT: '4321' },
    parse: agents.parseCodexLine, onEvent: e => { tracker.event(e); if (e.kind === 'text') texts.push(e.text); } });
  await tracker.finish(await p.done);
  const r = s.run();
  assert.equal(r.sessionId, 'th-123');
  assert.deepEqual(r.tokens, { input: 1000, output: 300, cacheRead: 200, cacheWrite: 0 });
  assert.equal(r.costSource, 'estimate');
  assert.ok(Math.abs(r.costUsd - (1000 * 1 + 200 * 0.1 + 300 * 10) / 1e6) < 1e-12);
  assert.equal(s.status(), 'needs_input');
  assert.equal(r.outcome, 'needs_input');
  assert.ok(r.endedAt);
  assert.deepEqual(texts, ['port=4321 args=2'], 'env reaches the agent process');
  const events = fs.readFileSync(require('../out/hooks.js').eventsFile(s.root, s.id, 'r1'), 'utf8');
  assert.match(events, /"tool":"shell"/);
  assert.match(events, /"tool":"edit","detail":"update src\/sum.js"/);
});

test('Codex headless: turn.failed → failed; review stays review; a stopped run is not a failure', async () => {
  const f = await ledgerWithRun('codex');
  const t1 = new RunTracker({ ledger: f.ledger, root: f.root, taskId: f.id, runId: 'r1', agent: 'codex' });
  const p1 = startLineAgent({ bin: process.execPath, args: [path.join(FIX, 'fake-codex.js')], cwd: f.root, env: { FAKE_MODE: 'fail' }, parse: agents.parseCodexLine, onEvent: e => t1.event(e) });
  const res = await p1.done;
  assert.equal(res.ok, false); assert.equal(res.reason, 'model overloaded');
  await t1.finish(res);
  assert.equal(f.status(), 'failed');

  const r = await ledgerWithRun('codex');
  await r.ledger.setStatus(r.id, 'review', 'codex');
  const t2 = new RunTracker({ ledger: r.ledger, root: r.root, taskId: r.id, runId: 'r1', agent: 'codex' });
  await t2.finish({ ok: true, reason: 'exited', code: 0 });
  assert.equal(r.status(), 'review', 'request_review via MCP is not undone by the exit');

  const st = await ledgerWithRun('codex');
  const t3 = new RunTracker({ ledger: st.ledger, root: st.root, taskId: st.id, runId: 'r1', agent: 'codex' });
  const p3 = startLineAgent({ bin: process.execPath, args: [path.join(FIX, 'fake-codex.js')], cwd: st.root, env: { FAKE_MODE: 'forever' }, parse: agents.parseCodexLine, onEvent: e => t3.event(e) });
  setTimeout(() => p3.stop(), 150);
  await t3.finish(await p3.done);
  assert.equal(st.status(), 'needs_input');
  assert.equal(st.run().exitReason, 'stopped');
});

test('budget: a headless run is stopped when the task budget is reached', async () => {
  const s = await ledgerWithRun('codex', { budget: { maxUsd: 2 }, model: 'gpt-5.5' });
  let proc;
  let hit;
  const tracker = new RunTracker({ ledger: s.ledger, root: s.root, taskId: s.id, runId: 'r1', agent: 'codex', model: 'gpt-5.5',
    prices: { 'gpt-5.5': { input: 1, output: 1 } }, onBudget: (spent, max) => { hit = { spent, max }; proc.stop(); } });
  proc = startLineAgent({ bin: process.execPath, args: [path.join(FIX, 'fake-codex.js')], cwd: s.root, env: { FAKE_MODE: 'forever' }, parse: agents.parseCodexLine, onEvent: e => tracker.event(e) });
  const t0 = Date.now();
  const res = await proc.done;
  await tracker.finish(res);
  assert.ok(Date.now() - t0 < 5000, 'stopped promptly');
  assert.equal(hit.max, 2);
  assert.ok(hit.spent >= 2 && hit.spent < 3, `spent ${hit.spent}`); // $1 per usage line at these prices
  assert.equal(s.status(), 'needs_input');
  assert.ok(s.ledger.get(s.id).log.some(l => /Budget reached: \$2\.00 of \$2\.00/.test(l.text)));
  assert.equal(cost.remainingBudget(s.ledger.get(s.id)), 0);
});

test('Claude headless: reported cost wins over telemetry; quota captured; hooks own status while running', async () => {
  const s = await ledgerWithRun('claude');
  let quota;
  const tracker = new RunTracker({ ledger: s.ledger, root: s.root, taskId: s.id, runId: 'r1', agent: 'claude', onQuota: q => quota = q });
  await tracker.otel(0.01, { input: 5 });
  assert.equal(s.run().costSource, 'otel');
  await tracker.otel(0.02, { output: 7 });
  assert.ok(Math.abs(s.run().costUsd - 0.03) < 1e-12, 'telemetry deltas add up');
  assert.deepEqual(s.run().tokens, { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 });
  const p = startLineAgent({ bin: process.execPath, args: [path.join(FIX, 'fake-claude.js')], cwd: s.root, parse: agents.parseClaudeLine, onEvent: e => tracker.event(e) });
  const res = await p.done;
  assert.equal(res.ok, true);
  await tracker.finish(res);
  const r = s.run();
  assert.equal(r.costUsd, 0.0421); assert.equal(r.costSource, 'reported'); assert.equal(r.turns, 4);
  assert.deepEqual(r.tokens, { input: 10, output: 50, cacheRead: 900, cacheWrite: 40 });
  assert.equal(r.sessionId, 'sess-9');
  await tracker.otel(0.5, {});
  assert.equal(s.run().costUsd, 0.0421, 'late telemetry does not override the reported total');
  assert.equal(quota.windows[0].utilization, 0.25);
  assert.equal(s.status(), 'running', 'Claude: Stop/SessionEnd hooks decide; a clean exit alone does not move status');
});

// ---------- ACP ----------

test('ACP: handshake, streamed messages, permission policy, MCP wired with auth; request_review reaches the board', async () => {
  const s = await ledgerWithRun('acp');
  const mcp = await startMcpServer(s.ledger, { agentName: 'acp' });
  try {
    const tracker = new RunTracker({ ledger: s.ledger, root: s.root, taskId: s.id, runId: 'r1', agent: 'acp' });
    const seen = [];
    const run = startAcp({
      command: process.execPath, args: [path.join(FIX, 'fake-acp.js')], cwd: s.root, env: { PORT: '4555', FAKE_TASK: s.id },
      prompt: 'work', mcp: { url: mcp.url, token: mcp.token }, onEvent: e => { seen.push(e); tracker.event(e); },
    });
    const res = await run.done;
    await tracker.finish(res);
    assert.equal(res.ok, true);
    assert.equal(res.reason, 'end_turn');
    const texts = seen.filter(e => e.kind === 'text').map(e => e.text);
    assert.equal(texts[0], 'Looking at the task.', 'chunks are joined into one message');
    assert.match(texts.at(-1), /perm1=yes perm2=no port=4555/, 'edits allowed, shell rejected by default; env reaches the agent');
    assert.ok(seen.some(e => e.kind === 'tool_result' && e.ok === false));
    assert.equal(s.run().sessionId, 'acp-s1');
    assert.equal(s.run().costUsd, 0.0615); assert.equal(s.run().costSource, 'reported', 'session cost from usage_update; context fill ignored');
    assert.deepEqual(s.run().tokens, { input: 12, output: 340, cacheRead: 5000, cacheWrite: 800 }, 'tokens from the prompt result');
    assert.equal(s.status(), 'review', 'the agent reported through the board MCP server');
  } finally { await mcp.close(); }
});

test('ACP: agents without HTTP MCP are warned about; no-handler policy; agent exit mid-prompt fails cleanly', async () => {
  const seen = [];
  const run = startAcp({ command: process.execPath, args: [path.join(FIX, 'fake-acp.js')], cwd: os.tmpdir(), env: { FAKE_NO_HTTP: '1' }, prompt: 'x', mcp: { url: 'http://127.0.0.1:1/mcp', token: 't' }, onEvent: e => seen.push(e) });
  assert.equal((await run.done).ok, true);
  assert.ok(seen.some(e => e.kind === 'error' && /does not support HTTP MCP/.test(e.text)));
  assert.equal(defaultPermission({ title: 'x', kind: 'execute', options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }] }), undefined, 'no reject option → cancel');
  const dead = startAcp({ command: process.execPath, args: ['-e', 'process.stdin.once("data", () => process.exit(3))'], cwd: os.tmpdir(), prompt: 'x', onEvent: () => {} });
  const r = await dead.done;
  assert.equal(r.ok, false);
  assert.match(r.reason, /exited \(3\)/);
});

// ---------- environments ----------

test('env: slots are unique per task, skip busy ports, are reused, and freed slots are reused', async () => {
  const mk = (id, e) => normalizeTask({ id, title: `Task ${id}`, env: e });
  const cfg = { portBase: 5000, portsPerTask: 5, maxSlots: 4 };
  const a = await env.allocateEnv(mk('aaaaaa1'), [], cfg, async () => true);
  assert.deepEqual([a.slot, a.portBase, a.portCount], [0, 5000, 5]);
  assert.match(a.composeProject, /^apm_task_aaaaaa1_aaaaaa$/);
  const ta = mk('aaaaaa1', a);
  const b = await env.allocateEnv(mk('bbbbbb2'), [ta], cfg, async p => p !== 5007); // something else holds 5007
  assert.equal(b.slot, 2, 'slot 1 skipped: a port in its block is busy');
  assert.deepEqual(await env.allocateEnv(ta, [ta], cfg), a, 'existing allocation reused');
  const c = await env.allocateEnv(mk('cccccc3'), [mk('bbbbbb2', b)], cfg, async () => true);
  assert.equal(c.slot, 0, 'released slot is reused');
  await assert.rejects(env.allocateEnv(mk('d'), [], cfg, async () => false), /No free port block between 5000 and 5019/);
  const v = env.envVars(ta, a);
  assert.equal(v.PORT, '5000'); assert.equal(v.PORT_4, '5004'); assert.equal(v.APM_PORT_LAST, '5004'); assert.equal(v.COMPOSE_PROJECT_NAME, a.composeProject);
  assert.equal(env.renderTemplate('DB=postgres://localhost/${APM_DB_NAME}?p=${PORT_1}&x=${NOPE}', v), `DB=postgres://localhost/${a.dbName}?p=5001&x=\${NOPE}`);
  assert.deepEqual(env.parseEnvFile('# c\nA=1\nexport B="two words"\n bad line\nC=\'3\''), { A: '1', B: 'two words', C: '3' });
});

test('env: provision writes .env.agentic (hidden from diffs), runs setup once, teardown cleans up; failing setup blocks', async () => {
  const repo = tmp('apm-env-');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.email', 'e@l'); git(repo, 'config', 'user.name', 'e');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init');
  const wt = path.join(repo + '-wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'task/x', wt);
  fs.mkdirSync(path.join(repo, '.agentic-pm'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agentic-pm', 'env.template'), 'DATABASE_URL=postgres://localhost/${APM_DB_NAME}\n');
  fs.writeFileSync(path.join(repo, '.agentic-pm', 'setup.sh'), 'echo "$PORT $DATABASE_URL $APM_ROOT" >> "$APM_ROOT/setup.log"\n');
  fs.writeFileSync(path.join(repo, '.agentic-pm', 'teardown.sh'), 'echo "down $PORT" >> "$APM_ROOT/setup.log"\n');
  const task = normalizeTask({ id: 'tt1234', title: 'Env task' });
  const cfg = { portBase: 4700, portsPerTask: 3, maxSlots: 10 };
  const p = await env.provision(repo, task, [task], wt, cfg);
  assert.equal(p.setup.ran, true);
  const text = fs.readFileSync(path.join(wt, '.env.agentic'), 'utf8');
  assert.match(text, new RegExp(`PORT=${p.env.portBase}`));
  assert.match(text, new RegExp(`DATABASE_URL=postgres://localhost/${p.env.dbName}`));
  assert.equal(p.vars.DATABASE_URL, `postgres://localhost/${p.env.dbName}`, 'template values reach processes');
  assert.equal(git(wt, 'status', '--porcelain'), '', 'env file is not a change');
  assert.deepEqual(await ev.changedFiles(wt, 'HEAD'), []);
  assert.equal(fs.realpathSync(env.gitCommonDir(wt)), fs.realpathSync(path.join(repo, '.git')), 'worktree resolves to the main .git');
  const again = await env.provision(repo, { ...task, env: p.env }, [task], wt, cfg);
  assert.equal(again.setup.ran, false, 'setup runs once per directory');
  assert.equal(fs.readFileSync(path.join(repo, 'setup.log'), 'utf8').trim().split('\n').length, 1);
  assert.equal(env.taskVars({ ...task, env: p.env }).DATABASE_URL, p.vars.DATABASE_URL);
  const td = await env.teardown(repo, { ...task, env: p.env });
  assert.equal(td.code, 0);
  assert.match(fs.readFileSync(path.join(repo, 'setup.log'), 'utf8'), new RegExp(`down ${p.env.portBase}`));
  assert.ok(!fs.existsSync(path.join(wt, '.env.agentic')));

  fs.writeFileSync(path.join(repo, '.agentic-pm', 'setup.sh'), 'echo "npm ci failed" >&2; exit 4\n');
  await assert.rejects(env.provision(repo, normalizeTask({ id: 'zz9', title: 'x' }), [], wt, cfg), /setup\.sh failed \(exit 4\): npm ci failed/);
});

test('env: two tasks run the same server at the same time without colliding (checks get the task env)', async () => {
  const dir = tmp('apm-srv-');
  fs.writeFileSync(path.join(dir, 'server-check.js'), `
    const http = require('http');
    const s = http.createServer((q, r) => r.end(process.env.APM_TASK_ID)).listen(+process.env.PORT, '127.0.0.1', async () => {
      await new Promise(r => setTimeout(r, 400)); // stay up while the other task's server starts
      const body = await (await fetch('http://127.0.0.1:' + process.env.PORT)).text();
      s.close(); process.exit(body === process.env.APM_TASK_ID ? 0 : 2);
    });
    s.on('error', e => { console.error(e.code); process.exit(3); });`);
  const cfg = { portBase: 4800, portsPerTask: 2, maxSlots: 10 };
  const t1 = normalizeTask({ id: 'srv001', title: 'one' });
  t1.env = (await env.provision(dir, t1, [t1], dir, cfg)).env;
  const t2 = normalizeTask({ id: 'srv002', title: 'two' });
  t2.env = (await env.provision(dir, t2, [t1, t2], dir, cfg)).env;
  assert.notEqual(t1.env.portBase, t2.env.portBase);
  const run = t => ev.runCheck(`node server-check.js`, dir, 10_000, env.envVars(t, t.env));
  const [a, b] = await Promise.all([run(t1), run(t2)]);
  assert.equal(a.result.exitCode, 0, a.output);
  assert.equal(b.result.exitCode, 0, b.output);
  // Control: the same two servers on one shared PORT do collide.
  const [c, d] = await Promise.all([run(t1), run({ ...t2, env: t1.env })]);
  assert.ok(c.result.exitCode !== 0 || d.result.exitCode !== 0, 'shared port collides (proves the test can fail)');
  assert.match(c.output + d.output, /EADDRINUSE/);
});

// ---------- cost ----------

test('cost: OTLP metrics → per-run deltas (cumulative ignored); spend summary; price lookup; labels', async () => {
  const kv = (k, v) => ({ key: k, value: { stringValue: v } });
  const body = { resourceMetrics: [{
    resource: { attributes: [kv('task.id', 't1'), kv('run.id', 'r1'), kv('service.name', 'claude-code')] },
    scopeMetrics: [{ metrics: [
      { name: 'claude_code.cost.usage', sum: { aggregationTemporality: 1, dataPoints: [{ asDouble: 0.01, attributes: [kv('user.email', 'x@y')] }, { asDouble: 0.02, attributes: [] }] } },
      { name: 'claude_code.token.usage', sum: { aggregationTemporality: 1, dataPoints: [{ asDouble: 7, attributes: [kv('type', 'input')] }, { asDouble: 3, attributes: [kv('type', 'cacheCreation')] }] } },
      { name: 'claude_code.cost.usage', sum: { aggregationTemporality: 2, dataPoints: [{ asDouble: 99 }] } },
      { name: 'claude_code.session.count', sum: { dataPoints: [{ asDouble: 1 }] } },
    ] }],
  }, { resource: { attributes: [] }, scopeMetrics: [{ metrics: [{ name: 'claude_code.cost.usage', sum: { aggregationTemporality: 1, dataPoints: [{ asDouble: 5 }] } }] }] }] };
  const d = cost.parseOtlpMetrics(body);
  assert.equal(d.length, 1, 'untagged runs (not ours) ignored');
  assert.ok(Math.abs(d[0].costUsd - 0.03) < 1e-12);
  assert.deepEqual(d[0].tokens, { input: 7, cacheWrite: 3 });
  assert.ok(!JSON.stringify(d).includes('x@y'), 'identity attributes are not kept');

  const now = new Date('2026-11-27T15:00:00');
  const at = h => new Date(now.getTime() - h * 3600_000).toISOString();
  const tasks = [normalizeTask({ id: 'a', title: 'a', runs: [
    { id: '1', agent: 'claude', cwd: '/', startedAt: at(1), outcome: 'ended', costUsd: 0.5, costSource: 'reported' },
    { id: '2', agent: 'codex', cwd: '/', startedAt: at(30), outcome: 'ended', costUsd: 1, costSource: 'estimate' },
    { id: '3', agent: 'claude', cwd: '/', startedAt: at(24 * 9), outcome: 'ended', costUsd: 10 },
    { id: '4', agent: 'claude', cwd: '/', startedAt: at(0), outcome: 'running' },
  ] })];
  assert.deepEqual(cost.spendSummary(tasks, now), { today: 0.5, week: 1.5, estimated: true, running: 1 });
  assert.equal(cost.priceFor('GPT-5.5-codex', { 'gpt-5': { input: 1, output: 1 }, 'gpt-5.5': { input: 2, output: 2 } }).input, 2, 'longest prefix wins');
  assert.equal(cost.estimateCost('o3', cost.ZERO, {}), undefined, 'no price → no made-up cost');
  assert.equal(cost.costLabel(0.0421, 'estimate'), '~$0.042');
  assert.equal(cost.costLabel(12.345, 'reported'), '$12.35');
  assert.equal(cost.taskSpend(normalizeTask({ title: 'x', runs: [{ id: 'r', agent: 'codex', cwd: '/', startedAt: at(1), outcome: 'ended', tokens: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 } }] })).unknownRuns, 1);
});

test('server: /otel/v1/metrics needs the token and reaches the handler; logs are accepted and dropped', async () => {
  const ledger = new Ledger(path.join(tmp('apm-otel-'), '.agentic-pm', 'tasks.json'));
  await ledger.load();
  const got = [];
  const mcp = await startMcpServer(ledger, { onOtel: async b => { got.push(b); } });
  try {
    const base = mcp.url.replace(/\/mcp$/, '/otel');
    const post = (p, auth) => fetch(base + p, { method: 'POST', body: '{"resourceMetrics":[]}', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${mcp.token}` } : {}) } });
    assert.equal((await post('/v1/metrics', false)).status, 401);
    assert.equal((await post('/v1/metrics', true)).status, 200);
    assert.equal((await post('/v1/logs', true)).status, 200);
    assert.equal(got.length, 1);
    const oe = cost.otelEnv(base, 'tok', 't1', 'r1');
    assert.equal(oe.OTEL_RESOURCE_ATTRIBUTES, 'task.id=t1,run.id=r1');
    assert.equal(oe.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, base + '/v1/metrics');
    assert.equal(oe.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE, 'delta');
  } finally { await mcp.close(); }
});

test('agent processes do not inherit a parent Claude session', () => {
  const { agentEnv } = require('../out/childEnv.js');
  const e = agentEnv({ X: '1' }, { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: 'p', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_USE_BEDROCK: '1' });
  assert.deepEqual(e, { PATH: '/bin', CLAUDE_CODE_USE_BEDROCK: '1', X: '1' });
});

test('budget: Claude stopping itself at --max-budget-usd ends in needs_input even when SessionEnd arrives before exit', async () => {
  const { handleHook } = require('../out/hooks.js');
  const s = await ledgerWithRun('claude', { budget: { maxUsd: 0.03 } });
  const tracker = new RunTracker({ ledger: s.ledger, root: s.root, taskId: s.id, runId: 'r1', agent: 'claude' });
  const [end] = agents.parseClaudeLine(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 0.19, num_turns: 2 }));
  await tracker.event(end);
  // Real order seen live: the result event, then the SessionEnd hook, then the process exit.
  await handleHook({ ledger: s.ledger, root: s.root }, { task: s.id, run: 'r1' }, { hook_event_name: 'SessionEnd', reason: 'other' });
  await tracker.finish({ ok: false, reason: 'exit 1', code: 1 });
  assert.equal(s.status(), 'needs_input');
  assert.equal(s.run().exitReason, 'budget');
  assert.ok(s.ledger.get(s.id).log.some(l => /Stopped at the task budget/.test(l.text)));
  assert.ok(!s.ledger.get(s.id).log.some(l => /before requesting review/.test(l.text)));
});

test('codexArgs: board tools auto-approved and per-task servers can listen in the workspace sandbox', () => {
  const a = agents.codexArgs({ cwd: '/w', mcpUrl: 'http://127.0.0.1:1/mcp', prompt: 'p', headless: true });
  assert.ok(a.includes(`mcp_servers.${require('../out/context.js').MCP_NAME}.default_tools_approval_mode="approve"`));
  assert.ok(a.includes('sandbox_workspace_write.network_access=true'));
  const ro = agents.codexArgs({ cwd: '/w', mcpUrl: 'u', prompt: 'p', sandbox: 'read-only' });
  assert.ok(!ro.includes('sandbox_workspace_write.network_access=true'));
  assert.equal(a[a.length - 1], 'p');
});

test('commitPending: commits agent work left uncommitted, never bookkeeping', async () => {
  const repo = tmp('apm-cp-');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.email', 't@l'); git(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.js'), '1\n'); fs.writeFileSync(path.join(repo, '.gitignore'), '.env.agentic\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(repo, '.env.agentic'), 'PORT=4100\n');
  assert.equal(await ev.commitPending(repo, 'x'), undefined, 'nothing to commit');
  fs.writeFileSync(path.join(repo, 'a.js'), '2\n');
  fs.writeFileSync(path.join(repo, 'b.js'), 'new\n');
  fs.mkdirSync(path.join(repo, '.agentic-pm'));
  fs.writeFileSync(path.join(repo, '.agentic-pm', 'tasks.json'), '{}');
  assert.deepEqual((await ev.pendingChanges(repo)).length, 2);
  const sha = await ev.commitPending(repo, 'Agent changes: t');
  assert.ok(sha);
  assert.deepEqual(git(repo, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['a.js', 'b.js']);
  assert.match(git(repo, 'status', '--porcelain'), /\.agentic-pm/);
});
