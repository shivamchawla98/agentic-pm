// Headless browser test for the task details form webview.
const path = require('path');
const os = require('os');
const assert = require('node:assert/strict');
const { taskFormHtml } = require('../out/taskFormHtml.js');
const { normalizeTask } = require('../out/schema.js');

function loadPlaywright() {
  try { return require('playwright'); } catch {}
  return require(path.join(os.homedir(), 'code/vscode/node_modules/playwright'));
}

const task = normalizeTask({
  id: 't1', title: 'Read port from env', status: 'ready', priority: 'high', owner: 'Shivam',
  createdAt: '2026-11-27T00:00:00Z',
  spec: { goal: 'Use PORT', acceptanceCriteria: [{ id: 'ac1', text: 'Uses process.env.PORT', status: 'met', evidence: 'line 3' }] },
  dependsOn: ['t2'], checks: ['npm test'], protectedPaths: ['tests/**'],
  memory: [{ at: '2026-11-27T01:00:00Z', author: 'claude', kind: 'decision', text: 'Fallback to 3000' }],
});
const others = [{ id: 't2', title: 'Base', status: 'ready' }, { id: 't3', title: 'Other', status: 'done' }];

const STUB = `
  window.__sent = [];
  window.acquireVsCodeApi = () => ({ postMessage(m) {
    window.__sent.push(m);
    if (m.type === 'ready') window.postMessage({ type: 'task', force: true, task: ${JSON.stringify(task)}, others: ${JSON.stringify(others)}, blockedBy: ['Base'] }, '*');
    if (m.type === 'save') setTimeout(() => window.postMessage({ type: 'saved' }, '*'), 10);
  } });
`;

(async () => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: { width: 900, height: 1400 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const html = taskFormHtml("'self'", 'n1').replace('<script nonce="n1">', `<script nonce="n1">${STUB}</script><script nonce="n1">`);
  await page.setContent(html);
  await page.waitForFunction(() => document.getElementById('title').value !== '');
  let passed = 0;
  const ok = n => { passed++; console.log('✔', n); };

  assert.equal(await page.inputValue('#title'), 'Read port from env');
  assert.equal(await page.inputValue('#status'), 'ready');
  assert.equal(await page.inputValue('#owner'), 'Shivam');
  assert.equal(await page.inputValue('#goal'), 'Use PORT');
  assert.equal(await page.inputValue('#checks'), 'npm test');
  assert.match(await page.innerText('#sub'), /blocked by: Base/);
  assert.equal(await page.isChecked('#deps input[value="t2"]'), true);
  assert.match(await page.innerText('#memory'), /decision.*Fallback to 3000/s);
  ok('loads every field, dependencies, memory and blocked state');

  await page.fill('#title', 'Read PORT from env');
  await page.selectOption('#status', 'backlog');
  await page.click('#addCrit');
  await page.locator('#criteria .item').nth(1).locator('input').fill('README mentions PORT');
  await page.check('#deps input[value="t3"]');
  await page.uncheck('#deps input[value="t2"]');
  await page.selectOption('#agent', 'codex');
  await page.fill('#model', 'gpt-5-codex');
  await page.fill('#maxUsd', '2.5');
  await page.fill('#protected', 'tests/**\n  fixtures/*  \n');
  await page.click('#save');
  await page.waitForFunction(() => document.getElementById('msg').textContent === 'Saved');
  const save = (await page.evaluate(() => window.__sent)).find(m => m.type === 'save').data;
  assert.equal(save.patch.title, 'Read PORT from env');
  assert.equal(save.status, 'backlog');
  assert.deepEqual(save.dependsOn, ['t3']);
  assert.deepEqual(save.patch.spec.acceptanceCriteria.map(c => [c.id, c.text]), [['ac1', 'Uses process.env.PORT'], ['ac2', 'README mentions PORT']]);
  assert.equal(save.patch.spec.acceptanceCriteria[0].evidence, 'line 3'); // evidence preserved on edit
  assert.deepEqual(save.patch.executor, { agent: 'codex', model: 'gpt-5-codex' });
  assert.deepEqual(save.patch.budget, { maxUsd: 2.5, maxTurns: undefined });
  assert.deepEqual(save.patch.protectedPaths, ['tests/**', 'fixtures/*']);
  ok('edits produce the exact save payload (criteria, deps, executor, budget, paths)');

  await page.locator('#criteria .item').nth(1).locator('button').click();
  assert.equal(await page.locator('#criteria .item').count(), 1);
  ok('criteria can be removed');

  await page.selectOption('#memKind', 'failed-approach');
  await page.fill('#memText', 'Regex parse was brittle');
  await page.click('#memAdd');
  const mem = (await page.evaluate(() => window.__sent)).filter(m => m.type === 'addMemory').at(-1);
  assert.deepEqual(mem, { type: 'addMemory', id: 't1', kind: 'failed-approach', text: 'Regex parse was brittle' });
  ok('memory entries are posted with kind');

  await page.fill('#title', 'unsaved edit');
  await page.click('#run');
  const run = (await page.evaluate(() => window.__sent)).filter(m => m.type === 'run').at(-1);
  assert.deepEqual(run, { type: 'run', id: 't1', dirty: true });
  ok('run warns host about unsaved changes');

  await page.evaluate(() => window.postMessage({ type: 'error', message: 'That dependency would create a cycle' }, '*'));
  await page.waitForFunction(() => document.getElementById('msg').className === 'err');
  ok('host errors are shown');

  assert.deepEqual(errors, []);
  ok('no page errors');
  await browser.close();
  console.log(`\n${passed} task form checks passed`);
})().catch(e => { console.error('✖', e.message); process.exit(1); });
