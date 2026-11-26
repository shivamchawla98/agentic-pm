const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrate, normalizeTask, serialize } = require('../out/schema.js');
const { nextReady, readyQueue, wouldCycle, blockers } = require('../out/graph.js');
const { Ledger } = require('../out/ledger.js');
const { renderTaskContext, writeAgentFiles } = require('../out/context.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apm-'));
const T = (o) => normalizeTask({ createdAt: '2026-01-01T00:00:00Z', ...o });

test('migrate: v1 array → v2 with status mapping and defaults', () => {
  const { file, migratedFrom } = migrate([
    { id: 'a', title: 'A', status: 'todo', priority: 'high', log: [{ at: 'x', text: 'hi' }] },
    { id: 'b', title: 'B', status: 'doing' },
    { id: 'c', title: 'C', status: 'done', worktree: '/w' },
  ]);
  assert.equal(migratedFrom, 1);
  assert.equal(file.version, 2);
  assert.deepEqual(file.tasks.map(t => t.status), ['ready', 'running', 'done']);
  assert.equal(file.tasks[0].priority, 'high');
  assert.deepEqual(file.tasks[0].spec, { goal: undefined, acceptanceCriteria: [], design: undefined });
  assert.deepEqual(file.tasks[0].dependsOn, []);
  assert.equal(file.tasks[2].worktree, '/w');
  assert.equal(file.tasks[0].log.length, 1);
});

test('migrate: v2 passes through and drops dangling/self dependencies', () => {
  const { file, migratedFrom } = migrate({ version: 2, tasks: [
    { id: 'a', title: 'A', status: 'ready', dependsOn: ['b', 'zzz', 'a'] }, { id: 'b', title: 'B', status: 'ready' },
  ] });
  assert.equal(migratedFrom, undefined);
  assert.deepEqual(file.tasks[0].dependsOn, ['b']);
});

test('normalizeTask: acceptance criteria from strings and objects', () => {
  const t = normalizeTask({ title: 'x', spec: { acceptanceCriteria: ['Returns 404', { text: 'Has test', verifiedBy: 'check' }, { nope: 1 }] } });
  assert.deepEqual(t.spec.acceptanceCriteria.map(c => [c.id, c.text, c.verifiedBy, c.status]),
    [['ac1', 'Returns 404', 'reviewer', 'pending'], ['ac2', 'Has test', 'check', 'pending']]);
});

test('graph: blockers, ready queue order, nextReady skips blocked', () => {
  const tasks = [
    T({ id: 'a', title: 'A', status: 'ready', priority: 'low' }),
    T({ id: 'b', title: 'B', status: 'ready', priority: 'high', dependsOn: ['c'] }),
    T({ id: 'c', title: 'C', status: 'running' }),
    T({ id: 'd', title: 'D', status: 'ready', priority: 'medium', dependsOn: ['e'] }),
    T({ id: 'e', title: 'E', status: 'done' }),
  ];
  assert.deepEqual(blockers(tasks[1], tasks).map(t => t.id), ['c']);
  assert.deepEqual(readyQueue(tasks).map(t => t.id), ['d', 'a']); // b blocked; d (medium) before a (low)
  assert.equal(nextReady(tasks).id, 'd');
});

test('graph: cycle detection', () => {
  const tasks = [T({ id: 'a', title: 'A', dependsOn: ['b'] }), T({ id: 'b', title: 'B', dependsOn: ['c'] }), T({ id: 'c', title: 'C' })];
  assert.equal(wouldCycle(tasks, 'c', ['a']), true);
  assert.equal(wouldCycle(tasks, 'c', []), false);
  assert.equal(wouldCycle(tasks, 'a', ['c']), false);
  assert.equal(wouldCycle(tasks, 'a', ['a']), true);
});

test('ledger: migrates v1 file on load and rewrites as v2', async () => {
  const dir = tmp(); const f = path.join(dir, 'tasks.json');
  fs.writeFileSync(f, JSON.stringify([{ id: 's1', title: 'Seed', status: 'todo' }]));
  const l = new Ledger(f);
  assert.equal(await l.load(), 1);
  const onDisk = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(onDisk.version, 2);
  assert.equal(onDisk.tasks[0].status, 'ready');
});

test('ledger: addMany resolves keys into dependencies; rejects cycles; remove cleans deps', async () => {
  const l = new Ledger(path.join(tmp(), 'tasks.json')); await l.load();
  const [a, b] = await l.addMany([
    { key: 'k1', title: 'Schema' },
    { key: 'k2', title: 'API', dependsOnKeys: ['k1'], acceptanceCriteria: ['Returns JSON'] },
  ]);
  assert.deepEqual(b.dependsOn, [a.id]);
  assert.equal(b.spec.acceptanceCriteria[0].text, 'Returns JSON');
  await assert.rejects(() => l.setDependsOn(a.id, [b.id]), /cycle/);
  await assert.rejects(() => l.setDependsOn(a.id, ['nope']), /Unknown dependency/);
  await l.remove(a.id);
  assert.deepEqual(l.get(b.id).dependsOn, []);
});

test('ledger: status events, memory and log', async () => {
  const l = new Ledger(path.join(tmp(), 'tasks.json')); await l.load();
  const t = await l.add({ title: 'X' });
  const events = [];
  l.on('status', (task, from, to) => events.push([from, to]));
  await l.setStatus(t.id, 'running', 'claude');
  await l.addMemory(t.id, 'decision', 'Use env PORT', 'claude');
  await assert.rejects(() => l.addMemory(t.id, 'bogus', 'x', 'y'), /Unknown memory kind/);
  assert.deepEqual(events, [['ready', 'running']]);
  assert.equal(l.get(t.id).memory[0].text, 'Use env PORT');
  assert.match(l.get(t.id).log.at(-1).text, /ready → running \(by claude\)/);
});

test('ledger: reload after external edit emits status change; own writes are ignored', async () => {
  const f = path.join(tmp(), 'tasks.json');
  const l = new Ledger(f); await l.load();
  const t = await l.add({ title: 'X' });
  let changes = 0; l.on('change', () => changes++);
  await l.load(); // echo of our own write
  assert.equal(changes, 0);
  const raw = JSON.parse(fs.readFileSync(f, 'utf8')); raw.tasks[0].status = 'review';
  fs.writeFileSync(f, JSON.stringify(raw));
  const seen = []; l.on('status', (_t, from, to) => seen.push(`${from}>${to}`));
  await l.load();
  assert.deepEqual(seen, ['ready>review']);
  assert.equal(l.get(t.id).status, 'review');
});

test('context: renders goal, criteria, deps, memory and tool rules; agent files written', async () => {
  const root = tmp();
  const l = new Ledger(path.join(root, '.agentic-pm', 'tasks.json')); await l.load();
  const dep = await l.add({ title: 'Base' });
  const t = await l.add({ title: 'Feature', goal: 'Ship it', acceptanceCriteria: ['Works'], dependsOn: [dep.id] });
  await l.addMemory(t.id, 'failed-approach', 'Regex parsing was too brittle', 'claude');
  const md = renderTaskContext(l.get(t.id), l.tasks);
  for (const s of ['Ship it', '(ac1) Works', `${dep.id}: Base (Ready)`, '[failed-approach] Regex parsing', 'request_review']) assert.ok(md.includes(s), s);
  const files = writeAgentFiles(root, l.get(t.id), l.tasks, { url: 'http://127.0.0.1:1/mcp', token: 'tok' });
  const mcp = JSON.parse(fs.readFileSync(files.mcpConfigFile, 'utf8'));
  assert.equal(mcp.mcpServers['agentic-pm'].headers.Authorization, 'Bearer tok');
  assert.equal((fs.statSync(files.mcpConfigFile).mode & 0o777), 0o600);
  const settings = JSON.parse(fs.readFileSync(files.settingsFile, 'utf8'));
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /^cat '.*context\.md'$/);
  assert.equal(fs.readFileSync(path.join(root, '.agentic-pm', '.gitignore'), 'utf8'), 'runs/\n*.tmp\n');
});
