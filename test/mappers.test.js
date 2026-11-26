const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../out/mappers.js');

test('Linear: identifier in title, priority mapping', () => {
  const base = { id: 'L1', identifier: 'ENG-12', title: 'Fix login', url: 'https://linear.app/x/ENG-12' };
  assert.deepEqual(m.mapLinearIssue({ ...base, priority: 1, description: 'd' }),
    { id: 'L1', title: 'ENG-12 Fix login', description: 'd', url: base.url, priority: 'high' });
  assert.equal(m.mapLinearIssue({ ...base, priority: 2 }).priority, 'high');
  assert.equal(m.mapLinearIssue({ ...base, priority: 3 }).priority, 'medium');
  assert.equal(m.mapLinearIssue({ ...base, priority: 4 }).priority, 'low');
  assert.equal(m.mapLinearIssue({ ...base, priority: 0 }).priority, 'medium');
});

test('Asana: skips completed tasks and empty section rows, maps tags to priority', () => {
  assert.equal(m.mapAsanaTask({ gid: '1', name: 'x', completed: true }), undefined);
  assert.equal(m.mapAsanaTask({ gid: '2', name: '  ', completed: false }), undefined);
  assert.deepEqual(m.mapAsanaTask({ gid: '3', name: 'Ship it', notes: 'n', permalink_url: 'u', completed: false, tags: [{ name: 'Urgent' }] }),
    { id: '3', title: 'Ship it', description: 'n', url: 'u', priority: 'high' });
});

const statusDb = {
  Name: { type: 'title', title: {} },
  Status: { type: 'status', status: { options: [{ name: 'Not started' }, { name: 'In progress' }, { name: 'Done' }] } },
  Priority: { type: 'select', select: { options: [{ name: 'High' }, { name: 'Low' }] } },
};

test('Notion: finds the done field (status > select > checkbox)', () => {
  assert.deepEqual(m.findNotionDoneField(statusDb), { name: 'Status', type: 'status', doneOption: 'Done' });
  assert.deepEqual(m.findNotionDoneField({ T: { type: 'title' }, Done: { type: 'checkbox', checkbox: {} } }), { name: 'Done', type: 'checkbox' });
  assert.equal(m.findNotionDoneField({ T: { type: 'title' } }), undefined);
});

test('Notion: maps open pages, skips done/archived/untitled', () => {
  const field = m.findNotionDoneField(statusDb);
  const page = (status, title = 'Write docs', extra = {}) => ({
    id: 'p1', url: 'https://notion.so/p1', ...extra,
    properties: {
      Name: { type: 'title', title: title ? [{ plain_text: title }] : [] },
      Status: { type: 'status', status: { name: status } },
      Priority: { type: 'select', select: { name: 'High' } },
    },
  });
  assert.deepEqual(m.mapNotionPage(page('In progress'), field), { id: 'p1', title: 'Write docs', url: 'https://notion.so/p1', priority: 'high' });
  assert.equal(m.mapNotionPage(page('Done'), field), undefined);
  assert.equal(m.mapNotionPage(page('In progress', 'x', { archived: true }), field), undefined);
  assert.equal(m.mapNotionPage(page('In progress', ''), field), undefined);
});

test('Notion: done update payloads', () => {
  assert.deepEqual(m.notionDoneUpdate({ name: 'Status', type: 'status', doneOption: 'Done' }), { Status: { status: { name: 'Done' } } });
  assert.deepEqual(m.notionDoneUpdate({ name: 'Done', type: 'checkbox' }), { Done: { checkbox: true } });
});
