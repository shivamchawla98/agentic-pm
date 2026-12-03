// Headless browser test for the Kanban board webview.
// Run: npm run test:board   (needs Playwright; uses the copy in ~/code/vscode/node_modules if not installed here)
const path = require('path');
const os = require('os');
const assert = require('node:assert/strict');
const { boardHtml } = require('../out/boardHtml.js');
const { COLUMNS } = require('../out/schema.js');

function loadPlaywright() {
  try { return require('playwright'); } catch {}
  return require(path.join(os.homedir(), 'code/vscode/node_modules/playwright'));
}

// Fake VS Code host: records messages and answers 'ready'/'move' like the real extension does.
const HOST_STUB = `
  window.__sent = [];
  const COLUMNS = ${JSON.stringify(COLUMNS)};
  window.__tasks = [
    { id: 'a', title: 'Read port from env', status: 'ready', priority: 'high', createdAt: '1', spec: { acceptanceCriteria: [{ id: 'ac1', text: 'x', status: 'met' }, { id: 'ac2', text: 'y', status: 'pending' }] } },
    { id: 'b', title: 'Return 404', status: 'ready', priority: 'medium', createdAt: '2', spec: { acceptanceCriteria: [] } },
    { id: 'c', title: 'Write README', status: 'running', priority: 'low', createdAt: '3', spec: { acceptanceCriteria: [] } },
    { id: 'd', title: 'Blocked thing', status: 'ready', priority: 'low', createdAt: '4', spec: { acceptanceCriteria: [] } },
  ];
  const push = () => window.postMessage({ type: 'tasks', columns: COLUMNS, blocked: { d: ['Return 404'] }, tasks: JSON.parse(JSON.stringify(window.__tasks)) }, '*');
  window.acquireVsCodeApi = () => ({
    postMessage(m) {
      window.__sent.push(m);
      if (m.type === 'ready') push();
      if (m.type === 'move') {
        const t = window.__tasks.find(x => x.id === m.id), c = COLUMNS.find(x => x.id === m.column);
        if (t && c) t.status = c.dropStatus;
        setTimeout(push, 20);
      }
    },
  });
`;

async function center(page, selector) {
  const b = await page.locator(selector).boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

async function dragTo(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + (to.x - from.x) * i / 10, from.y + (to.y - from.y) * i / 10);
  await page.mouse.up();
  await page.waitForTimeout(100);
}

const colOf = (page, id) => page.locator(`.card[data-id="${id}"]`).evaluate(el => el.closest('.col').dataset.status);
const moves = page => page.evaluate(() => window.__sent.filter(m => m.type === 'move'));

(async () => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  // Inject the fake host ahead of the board script (same nonce so the page CSP allows it).
  const html = boardHtml("'self'", 'testnonce').replace('<script nonce="testnonce">', `<script nonce="testnonce">${HOST_STUB}</script><script nonce="testnonce">`);
  await page.setContent(html);
  await page.waitForSelector('.card[data-id="a"]');
  let passed = 0;
  const ok = name => { passed++; console.log('✔', name); };

  // 1. Drag a card from Todo into Doing.
  await dragTo(page, await center(page, '.card[data-id="a"]'), await center(page, '.col[data-status="running"]'));
  assert.deepEqual((await moves(page)).at(-1), { type: 'move', id: 'a', column: 'running' });
  assert.equal(await colOf(page, 'a'), 'running');
  ok('drag Ready → In progress sends move and re-renders card there');

  // 2. Drag into Done (an empty column, drop on its empty area).
  await dragTo(page, await center(page, '.card[data-id="c"]'), await center(page, '.col[data-status="done"]'));
  assert.equal(await colOf(page, 'c'), 'done');
  ok('drag into empty Done column works');

  // 3. A click (no movement) must not move the card.
  const before = (await moves(page)).length;
  const b = await center(page, '.card[data-id="b"] .title');
  await page.mouse.move(b.x, b.y); await page.mouse.down(); await page.mouse.up();
  await page.waitForTimeout(80);
  assert.equal((await moves(page)).length, before);
  assert.equal(await colOf(page, 'b'), 'ready');
  ok('click without dragging does not move the card');

  // 4. Dropping back on the same column sends nothing.
  await dragTo(page, await center(page, '.card[data-id="b"]'), await center(page, '.col[data-status="ready"] h2'));
  assert.equal((await moves(page)).length, before);
  ok('drop on the same column is a no-op');

  // 5. Arrow buttons move without dragging.
  await page.click('.card[data-id="b"] button[data-a="right"]');
  await page.waitForTimeout(80);
  assert.equal(await colOf(page, 'b'), 'running');
  await page.click('.card[data-id="b"] button[data-a="left"]');
  await page.waitForTimeout(80);
  assert.equal(await colOf(page, 'b'), 'ready');
  ok('← / → buttons move cards between columns');

  // 6. Action buttons post their message and do not start a drag.
  await page.click('.card[data-id="b"] button[data-a="run"]');
  assert.deepEqual((await page.evaluate(() => window.__sent)).at(-1), { type: 'run', id: 'b' });
  ok('▶ posts a run message');

  // 7. Five columns, blocked badge, criteria progress.
  assert.equal(await page.locator('.col').count(), 5);
  assert.match(await page.locator('.card[data-id="d"]').innerText(), /blocked by 1/);
  assert.equal(await page.locator('.card[data-id="d"].blocked').count(), 1);
  ok('five columns; blocked tasks are marked');

  // 8. No leftover drag artefacts.
  assert.equal(await page.locator('.ghost').count(), 0);
  assert.equal(await page.locator('.col.over').count(), 0);
  ok('no ghost or highlight left after drops');

  await browser.close();
  console.log(`\n${passed} board checks passed`);
})().catch(e => { console.error('✖', e.message); process.exit(1); });
