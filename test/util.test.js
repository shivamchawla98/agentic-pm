// Run with: npm test  (compiles first, then uses Node's built-in test runner)
const test = require('node:test');
const assert = require('node:assert/strict');
const { extractJsonArray, toPlannedTasks, findTodos, slugify } = require('../out/util.js');

test('extractJsonArray handles prose and code fences around the array', () => {
  const text = 'Here you go:\n```json\n[{"title":"a"},{"title":"b"}]\n```\nDone.';
  assert.deepEqual(extractJsonArray(text), [{ title: 'a' }, { title: 'b' }]);
});

test('extractJsonArray throws when there is no array', () => {
  assert.throws(() => extractJsonArray('no json here'), /No JSON array/);
});

test('toPlannedTasks drops bad items, defaults priority and keys', () => {
  const out = toPlannedTasks([{ title: ' Build API ', priority: 'urgent' }, { nope: 1 }, { title: '' }, { title: 'X', priority: 'high', description: ' d ' }]);
  assert.deepEqual(out, [
    { key: 't1', title: 'Build API', description: undefined, priority: 'medium', acceptanceCriteria: [], dependsOnKeys: [] },
    { key: 't2', title: 'X', description: 'd', priority: 'high', acceptanceCriteria: [], dependsOnKeys: [] },
  ]);
});

test('toPlannedTasks keeps criteria and valid dependency keys only', () => {
  const out = toPlannedTasks([
    { key: 'db', title: 'Schema', acceptanceCriteria: [' Migrations run ', 5, ''] },
    { key: 'api', title: 'API', dependsOn: ['db', 'ghost', 'api'] },
  ]);
  assert.deepEqual(out[0].acceptanceCriteria, ['Migrations run']);
  assert.deepEqual(out[1].dependsOnKeys, ['db']);
});

test('findTodos finds TODO/FIXME across comment styles with 1-based lines', () => {
  const src = [
    'const a = 1; // TODO: handle errors',
    '# FIXME broken on windows',
    '/* TODO(shivam): refactor this */',
    '<!-- TODO: add footer -->',
    'const todo = "TODO not a comment";',
    '// just a comment',
  ].join('\n');
  assert.deepEqual(findTodos(src), [
    { line: 1, tag: 'TODO', text: 'handle errors' },
    { line: 2, tag: 'FIXME', text: 'broken on windows' },
    { line: 3, tag: 'TODO', text: 'refactor this' },
    { line: 4, tag: 'TODO', text: 'add footer' },
  ]);
});

test('slugify makes branch-safe names', () => {
  assert.equal(slugify('Add user login: email + password!'), 'add-user-login-email-password');
  assert.equal(slugify('!!!'), 'task');
  assert.equal(slugify('a'.repeat(50), 10), 'aaaaaaaaaa');
});
