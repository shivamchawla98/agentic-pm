// M2: evidence-gated Done (PRD R10) — globs, the gate, and real git/process verification.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { normalizeTask } = require('../out/schema.js');
const { Ledger } = require('../out/ledger.js');
const ev = require('../out/evidence.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ev-'));
const T = (o) => normalizeTask({ createdAt: '2026-01-01T00:00:00Z', title: 'x', ...o });
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();

function repo() {
  const d = tmp();
  sh(d, 'init', '-q', '-b', 'main');
  sh(d, 'config', 'user.email', 't@t'); sh(d, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(d, 'src')); fs.mkdirSync(path.join(d, 'tests'));
  fs.writeFileSync(path.join(d, 'src/a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(d, 'tests/a.test.js'), 'assert(1)\n');
  fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules/\n');
  sh(d, 'add', '-A'); sh(d, 'commit', '-qm', 'init');
  return d;
}

test('globs: directories, ** and basename patterns', () => {
  const m = ev.matchesGlob;
  assert.equal(m('tests/a.test.js', 'tests/**'), true);
  assert.equal(m('tests/deep/b.js', 'tests/**'), true);
  assert.equal(m('src/tests/a.js', 'tests/**'), false, 'slash patterns are anchored');
  assert.equal(m('tests/a.test.js', 'tests'), true, 'a directory name covers its contents');
  assert.equal(m('src/tests/a.js', 'tests'), true, 'no-slash patterns match at any depth');
  assert.equal(m('src/a.test.js', '*.test.js'), true);
  assert.equal(m('src/a.js', '*.test.js'), false);
  assert.equal(m('src/x/y/snap.snap', 'src/**/*.snap'), true);
  assert.equal(m('src/snap.snap', 'src/**/*.snap'), true);
  assert.equal(m('./fixtures/a.json', 'fixtures/'), true);
  assert.equal(m('a.js', 'a?js'), true);
  assert.equal(m('a.b.c', 'a.b'), false, 'dots are literal');
  assert.deepEqual(ev.protectedViolations(['src/a.js', 'tests/a.test.js'], ['tests/**', '  ']), ['tests/a.test.js']);
});

test('gate: nothing required → ok; verification required when checks or protected paths exist', () => {
  assert.deepEqual(ev.gate(T({})), { required: false, ok: true, reasons: [] });
  const t = T({ checks: ['npm test'] });
  const g = ev.gate(t);
  assert.equal(g.ok, false);
  assert.match(g.reasons[0], /Not verified/);
});

test('gate: failing checks, protected violations and stale config are all reported', () => {
  const t = T({ checks: ['npm test', 'npm run lint'], protectedPaths: ['tests/**'] });
  t.verification = {
    at: 'x', by: 'u', cwd: '/', fingerprint: 'f', configHash: ev.configHash(t),
    checks: [{ command: 'npm test', exitCode: 1, passed: false, durationMs: 1 }, { command: 'npm run lint', exitCode: null, passed: false, durationMs: 1, timedOut: true }],
    changedFiles: ['tests/a.test.js'], protectedViolations: ['tests/a.test.js'],
  };
  const r = ev.gate(t).reasons.join('\n');
  assert.match(r, /Check failed: npm test \(exit 1\)/);
  assert.match(r, /npm run lint \(timed out\)/);
  assert.match(r, /Protected files changed: tests\/a\.test\.js/);
  t.checks.push('npm run build');
  assert.match(ev.gate(t).reasons.join('\n'), /edited after the last verification/);
});

test('gate: criteria by verification method', () => {
  const t = T({ checks: ['true'], spec: { acceptanceCriteria: [
    { text: 'reviewer one' }, { text: 'agent one', verifiedBy: 'agent-evidence', status: 'met' }, { text: 'check one', verifiedBy: 'check' },
  ] } });
  t.verification = { at: 'x', by: 'u', cwd: '/', fingerprint: 'f', configHash: ev.configHash(t),
    checks: [{ command: 'true', exitCode: 0, passed: true, durationMs: 1 }], changedFiles: [], protectedViolations: [] };
  assert.deepEqual(ev.gate(t).reasons, ['Criterion ac1 not confirmed by a reviewer: reviewer one']);
  t.spec.acceptanceCriteria[0].confirmed = true;
  assert.equal(ev.gate(t).ok, true);
  t.verification.checks[0].passed = false;
  assert.ok(ev.gate(t).reasons.some(r => /ac3 needs passing checks/.test(r)));
});

test('ledger: Done refused without evidence; override is logged and cleared when reopened', async () => {
  const l = new Ledger(path.join(tmp(), 'tasks.json'));
  await l.load();
  const t = await l.add({ title: 'Gate me', acceptanceCriteria: ['works'] });
  await assert.rejects(l.setStatus(t.id, 'done'), /Cannot mark Done: Criterion ac1 not confirmed/);
  assert.equal(l.get(t.id).status, 'ready');
  await l.setStatus(t.id, 'done', 'shivam', undefined, { override: 'Checked by hand' });
  assert.equal(l.get(t.id).status, 'done');
  assert.equal(l.get(t.id).doneOverride.reason, 'Checked by hand');
  assert.ok(l.get(t.id).log.some(e => /Done override by shivam: Checked by hand/.test(e.text)));
  await l.setStatus(t.id, 'ready');
  assert.equal(l.get(t.id).doneOverride, undefined);
  await l.confirmCriterion(t.id, 'ac1', true);
  await l.setStatus(t.id, 'done');
  assert.equal(l.get(t.id).status, 'done');
  const plain = await l.add({ title: 'No requirements' });
  await l.setStatus(plain.id, 'done');
  assert.equal(l.get(plain.id).status, 'done');
});

test('ledger: a new run clears old evidence; updateRun saves only on change', async () => {
  const l = new Ledger(path.join(tmp(), 'tasks.json'));
  await l.load();
  const t = await l.add({ title: 'Runs' });
  await l.setVerification(t.id, { at: 'x', by: 'u', cwd: '/', fingerprint: 'f', configHash: 'c', checks: [], changedFiles: [], protectedViolations: [] });
  assert.ok(l.get(t.id).verification);
  await l.addRun(t.id, { id: 'r1', agent: 'claude', cwd: '/w', startedAt: 'now', outcome: 'running' });
  assert.equal(l.get(t.id).verification, undefined);
  let saves = 0;
  l.on('change', () => saves++);
  await l.updateRun(t.id, 'r1', { outcome: 'running' });
  assert.equal(saves, 0);
  await l.updateRun(t.id, 'r1', { sessionId: 's1' });
  assert.equal(saves, 1);
  const again = new Ledger(l.file); await again.load();
  assert.equal(again.get(t.id).runs[0].sessionId, 's1', 'runs survive a reload');
});

test('git: changed files since base include committed, uncommitted and untracked; bookkeeping excluded', async () => {
  const d = repo();
  const base = (await ev.headCommit(d));
  fs.writeFileSync(path.join(d, 'src/a.js'), 'module.exports = 2;\n');
  sh(d, 'commit', '-qam', 'change a');
  fs.writeFileSync(path.join(d, 'tests/a.test.js'), 'assert(2)\n'); // uncommitted
  fs.writeFileSync(path.join(d, 'src/new.js'), 'x\n'); // untracked
  fs.mkdirSync(path.join(d, '.agentic-pm')); fs.writeFileSync(path.join(d, '.agentic-pm/tasks.json'), '{}');
  fs.mkdirSync(path.join(d, 'node_modules')); fs.writeFileSync(path.join(d, 'node_modules/x.js'), 'x');
  assert.deepEqual(await ev.changedFiles(d, base), ['src/a.js', 'src/new.js', 'tests/a.test.js']);
  assert.deepEqual(await ev.changedFiles(d), ['src/new.js', 'tests/a.test.js'], 'default base is HEAD');
  sh(d, 'rm', '-qf', 'tests/a.test.js');
  assert.ok((await ev.changedFiles(d, base)).includes('tests/a.test.js'), 'deleting a protected file counts');
  assert.match(await ev.diffSince(d, base), /module\.exports = 2/);
});

test('git: fingerprint changes with any file change, ignores bookkeeping, leaves the real index alone', async () => {
  const d = repo();
  const f1 = await ev.fingerprint(d);
  assert.equal(await ev.fingerprint(d), f1, 'stable');
  fs.mkdirSync(path.join(d, '.agentic-pm')); fs.writeFileSync(path.join(d, '.agentic-pm/tasks.json'), '{"a":1}');
  assert.equal(await ev.fingerprint(d), f1, 'bookkeeping ignored');
  fs.writeFileSync(path.join(d, 'src/untracked.js'), 'x');
  const f2 = await ev.fingerprint(d);
  assert.notEqual(f2, f1, 'untracked file changes it');
  fs.writeFileSync(path.join(d, 'src/a.js'), 'changed');
  assert.notEqual(await ev.fingerprint(d), f2, 'edit changes it');
  assert.equal(sh(d, 'status', '--porcelain'), ' M src/a.js\n?? .agentic-pm/\n?? src/untracked.js\n', 'nothing staged');
});

test('checks: pass, fail with output, timeout; verify records everything', async () => {
  const d = repo();
  const ok = await ev.runCheck('echo hello && echo "CI=$CI"', d);
  assert.equal(ok.result.passed, true);
  assert.match(ok.output, /hello\nCI=true/);
  const bad = await ev.runCheck('echo boom >&2; exit 3', d);
  assert.deepEqual([bad.result.passed, bad.result.exitCode], [false, 3]);
  assert.match(bad.output, /boom/);
  const slow = await ev.runCheck('sleep 5', d, 300);
  assert.deepEqual([slow.result.passed, slow.result.timedOut, slow.result.exitCode], [false, true, null]);

  const base = await ev.headCommit(d);
  const t = T({ checks: ['test -f src/a.js', 'grep -q 2 src/a.js'], protectedPaths: ['tests/**'] });
  fs.writeFileSync(path.join(d, 'tests/a.test.js'), 'tampered');
  const progress = [];
  const { verification: v, outputs } = await ev.verify(t, d, { by: 'tester', baseCommit: base, onProgress: m => progress.push(m) });
  assert.deepEqual(v.checks.map(c => c.passed), [true, false]);
  assert.deepEqual(v.protectedViolations, ['tests/a.test.js']);
  assert.equal(outputs.length, 2);
  assert.equal(progress.length, 3);
  t.verification = v;
  assert.equal(ev.gate(t).ok, false);
  assert.equal(await ev.isFresh(v), true);
  fs.writeFileSync(path.join(d, 'src/a.js'), 'module.exports = 2;\n');
  assert.equal(await ev.isFresh(v), false, 'a change after Verify makes it stale');
  fs.writeFileSync(path.join(d, 'tests/a.test.js'), 'assert(1)\n');
  t.verification = (await ev.verify(t, d, { by: 'tester', baseCommit: base })).verification;
  assert.equal(ev.gate(t).ok, true, 'fixed code + restored test passes the gate');
});
