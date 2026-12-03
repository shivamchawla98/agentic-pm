// Headless browser test for the review panel webview (PRD R11).
const path = require('path');
const os = require('os');
const assert = require('node:assert/strict');
const { reviewHtml } = require('../out/reviewHtml.js');
const { normalizeTask } = require('../out/schema.js');
const { gate, configHash } = require('../out/evidence.js');

function loadPlaywright() {
  try { return require('playwright'); } catch {}
  return require(path.join(os.homedir(), 'code/vscode/node_modules/playwright'));
}

const task = normalizeTask({
  id: 't1', title: 'Fix sum', status: 'review', branch: 'task/t1-fix-sum', owner: 'Shivam', executor: { agent: 'claude', model: 'sonnet' },
  createdAt: '2026-11-27T00:00:00Z', checks: ['npm test'], protectedPaths: ['test/**'],
  spec: { goal: 'sum() adds', acceptanceCriteria: [
    { id: 'ac1', text: 'sum(2,2) is 4', status: 'met', evidence: 'src/sum.js line 1 returns a + b' },
    { id: 'ac2', text: 'No new deps', status: 'met', evidence: 'package.json untouched' },
  ] },
  runs: [{ id: 'r1', agent: 'claude', model: 'sonnet', cwd: '/w', startedAt: '2026-11-27T10:00:00Z', endedAt: '2026-11-27T10:03:00Z', outcome: 'review', exitReason: 'other', transcriptPath: '/t.jsonl', tokens: { input: 10, output: 200, cacheRead: 1000, cacheWrite: 50 }, costUsd: 0.12 }],
  log: [{ at: '2026-11-27T10:03:00Z', text: 'Status running → review (by claude)' }],
});
task.verification = { at: '2026-11-27T10:04:00Z', by: 'auto', cwd: '/w', fingerprint: 'f', configHash: configHash(task),
  checks: [{ command: 'npm test', exitCode: 1, passed: false, durationMs: 1500 }], changedFiles: ['src/sum.js', 'test/sum.test.js'], protectedViolations: ['test/sum.test.js'] };
const data = {
  task, gate: gate(task), fresh: false, isolated: true, cwd: '/w', base: 'abc1234567',
  changed: [{ path: 'src/sum.js', protected: false }, { path: 'test/sum.test.js', protected: true }],
  diff: 'diff --git a/src/sum.js b/src/sum.js\n@@ -1 +1 @@\n-return a - b\n+return a + b\n', diffTruncated: false,
  outputs: [{ command: 'npm test', output: 'AssertionError: expected 4' }],
};

const STUB = `
  window.__sent = [];
  window.acquireVsCodeApi = () => ({ postMessage(m) {
    window.__sent.push(m);
    if (m.type === 'ready') window.postMessage({ type: 'review', data: ${JSON.stringify(data)} }, '*');
  } });
`;

(async () => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: { width: 1000, height: 1600 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent(reviewHtml("'self'", 'n1').replace('<script nonce="n1">', `<script nonce="n1">${STUB}</script><script nonce="n1">`));
  await page.waitForSelector('#gate');
  const sent = () => page.evaluate(() => window.__sent);
  let passed = 0;
  const ok = n => { passed++; console.log('✔', n); };

  const gateText = await page.innerText('#gate');
  assert.match(gateText, /Not ready for Done/);
  assert.match(gateText, /Check failed: npm test \(exit 1\)/);
  assert.match(gateText, /Protected files changed: test\/sum\.test\.js/);
  assert.match(gateText, /ac1 not confirmed/);
  assert.match(gateText, /Files changed after the last verification/);
  assert.match(await page.innerText('#accept'), /Accept & merge…/);
  ok('gate lists every reason, including stale verification; accept shows it needs a decision');

  assert.match(await page.innerText('.crit[data-crit="ac1"]'), /Agent evidence: src\/sum\.js line 1/);
  await page.check('input[data-confirm="ac1"]');
  assert.deepEqual((await sent()).at(-1), { type: 'confirm', id: 'ac1', confirmed: true });
  await page.click('#confirmAll');
  assert.deepEqual((await sent()).at(-1), { type: 'confirmAll' });
  ok('criteria show evidence; confirm and confirm-all post to the host');

  await page.click('.check summary');
  assert.match(await page.innerText('.check pre'), /AssertionError: expected 4/);
  assert.equal(await page.locator('.files li.prot').count(), 1);
  assert.match(await page.innerText('.files li.prot'), /protected!/);
  assert.equal(await page.locator('#diff .a').count(), 1);
  assert.equal(await page.locator('#diff .d').count(), 1);
  ok('check output, protected file flag, coloured diff');

  await page.click('button[data-file="src/sum.js"]');
  assert.deepEqual((await sent()).at(-1), { type: 'openFile', path: 'src/sum.js' });
  await page.click('button[data-transcript="r1"]');
  assert.deepEqual((await sent()).at(-1), { type: 'openTranscript', runId: 'r1' });
  assert.match(await page.innerText('#runs'), /3m\s+1,060 in \/ 200 out\s+\$0\.12/);
  ok('runs table shows tokens, cost, duration; files and transcripts open');

  for (const id of ['verify', 'accept']) {
    await page.click('#' + id);
    assert.equal((await sent()).at(-1).type, id);
  }
  ok('Verify and Accept post');

  await page.click('#changes');
  await page.fill('#changesText', 'Do not touch the test; fix sum instead');
  // A live refresh mid-typing must not wipe the text.
  await page.evaluate(d => window.postMessage({ type: 'review', data: d }, '*'), data);
  await page.waitForTimeout(50);
  assert.equal(await page.inputValue('#changesText'), 'Do not touch the test; fix sum instead');
  await page.click('#changesSend');
  assert.deepEqual((await sent()).at(-1), { type: 'requestChanges', text: 'Do not touch the test; fix sum instead' });
  await page.click('#reject');
  await page.fill('#rejectText', 'Wrong approach');
  await page.click('#rejectSend');
  assert.deepEqual((await sent()).at(-1), { type: 'reject', reason: 'Wrong approach' });
  ok('request changes and reject send their text; typed text survives refreshes');

  await page.evaluate(() => window.postMessage({ type: 'busy', label: 'Verifying…' }, '*'));
  await page.waitForTimeout(30);
  assert.equal(await page.isDisabled('#accept'), true);
  assert.match(await page.innerText('#busy'), /Verifying/);
  ok('buttons disabled while busy');

  const good = JSON.parse(JSON.stringify(data));
  good.task.verification.checks[0].passed = true; good.task.verification.checks[0].exitCode = 0;
  good.task.verification.protectedViolations = [];
  good.task.spec.acceptanceCriteria.forEach(c => c.confirmed = true);
  good.gate = { required: true, ok: true, reasons: [] };
  good.fresh = true;
  await page.evaluate(d => { window.postMessage({ type: 'busy', label: '' }, '*'); window.postMessage({ type: 'review', data: d }, '*'); }, good);
  await page.waitForFunction(() => /Ready to accept/.test(document.getElementById('gate').innerText));
  assert.match(await page.innerText('#accept'), /^✓ Accept & merge$/);
  ok('passing evidence shows Ready to accept');

  assert.deepEqual(errors, []);
  ok('no page errors');
  await browser.close();
  console.log(`\n${passed} review checks passed`);
})().catch(e => { console.error('✖', e.message); process.exit(1); });
