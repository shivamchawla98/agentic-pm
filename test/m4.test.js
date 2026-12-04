// M4: two-way tracker sync (PRD R21), spec imports (R3), PR body (R15).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Ledger } = require('../out/ledger.js');
const { normalizeTask } = require('../out/schema.js');
const sync = require('../out/sync.js');
const { collect, apply, allOps } = require('../out/syncEngine.js');
const { linearTracker, linearGql, githubTracker } = require('../out/trackers.js');
const spec = require('../out/specImport.js');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));

// ---------- a fake Linear GraphQL API (real HTTP, so linearGql is exercised too) ----------

function fakeLinear() {
  const states = [
    { id: 's-backlog', name: 'Backlog', type: 'backlog', position: 0 }, { id: 's-todo', name: 'Todo', type: 'unstarted', position: 1 },
    { id: 's-prog', name: 'In Progress', type: 'started', position: 2 }, { id: 's-rev', name: 'In Review', type: 'started', position: 3 },
    { id: 's-done', name: 'Done', type: 'completed', position: 4 }, { id: 's-cancel', name: 'Canceled', type: 'canceled', position: 5 },
  ];
  const issues = new Map();
  issues.set('lin-1', { id: 'lin-1', identifier: 'ENG-1', title: 'Add CSV export', state: 's-todo', assignee: 'Shivam', team: 'team-1', updatedAt: '2026-11-27T00:00:00Z' });
  const comments = [], attachments = [], calls = [];
  let n = 1;
  const issueOut = i => ({ id: i.id, identifier: i.identifier, title: i.title, url: `https://linear.app/x/issue/${i.identifier}`, updatedAt: i.updatedAt,
    state: { name: states.find(s => s.id === i.state).name, type: states.find(s => s.id === i.state).type },
    assignee: i.assignee ? { name: i.assignee, displayName: i.assignee } : null, team: { id: i.team } });
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      const { query, variables: v } = JSON.parse(b);
      calls.push({ auth: req.headers.authorization, query: query.replace(/\s+/g, ' ').slice(0, 60) });
      let data;
      if (req.headers.authorization !== 'lin_test_key') return res.end(JSON.stringify({ errors: [{ message: 'Authentication required' }] }));
      if (/issue\(id:/.test(query) && /^query/.test(query.trim())) data = { issue: issues.has(v.id) ? issueOut(issues.get(v.id)) : null };
      else if (/team\(id:/.test(query)) data = { team: { states: { nodes: states } } };
      else if (/commentCreate/.test(query)) { comments.push(v.i); data = { commentCreate: { success: true } }; }
      else if (/attachmentLinkURL/.test(query)) { attachments.push(v); data = { attachmentLinkURL: { success: true } }; }
      else if (/issueUpdate/.test(query)) { issues.get(v.id).state = v.s; data = { issueUpdate: { success: true } }; }
      else if (/issueCreate/.test(query)) {
        const id = `lin-${++n}`; const i = { id, identifier: `ENG-${n}`, title: v.i.title, state: 's-todo', team: v.i.teamId, parent: v.i.parentId, description: v.i.description, updatedAt: '2026-11-27T01:00:00Z' };
        issues.set(id, i); data = { issueCreate: { success: true, issue: { id, identifier: i.identifier, url: `https://linear.app/x/issue/${i.identifier}` } } };
      } else data = {};
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data }));
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({
    url: `http://127.0.0.1:${server.address().port}/graphql`, issues, comments, attachments, calls, stateName: id => states.find(s => s.id === id).name,
    writes: () => calls.filter(c => /mutation/.test(c.query)).length, close: () => new Promise(x => server.close(x)),
  })));
}

async function linearSetup() {
  const lin = await fakeLinear();
  const root = tmp('apm-m4-');
  const ledger = new Ledger(path.join(root, '.agentic-pm', 'tasks.json'));
  await ledger.load();
  // As the existing Linear import creates it.
  const t = await ledger.add({ title: 'ENG-1 Add CSV export', owner: 'Shivam', acceptanceCriteria: [{ text: 'Export has a header row', verifiedBy: 'check' }],
    source: { type: 'external', provider: 'linear', id: 'lin-1', url: 'https://linear.app/x/issue/ENG-1' } });
  const trackers = { linear: linearTracker(linearGql('lin_test_key', lin.url)) };
  return { lin, root, ledger, id: t.id, trackers, task: () => ledger.get(t.id) };
}

test('Linear exit criterion: imported issue gets sub-issues, status, PR and cost written back — only what is confirmed', async () => {
  const s = await linearSetup();
  try {
    // An agent splits the work (create_subtask) and starts.
    const sub = await s.ledger.add({ title: 'Write the CSV serializer', source: { type: 'subtask', parentId: s.id } });
    await s.ledger.setStatus(s.id, 'running', 'agent');

    // 1) Nothing confirmed → nothing written.
    let c = await collect(s.ledger, s.trackers);
    assert.deepEqual(allOps(c).map(o => o.kind).sort(), ['create_subtask', 'set_state']);
    await apply(s.ledger, s.trackers, c, () => false);
    assert.equal(s.lin.writes(), 0, 'declined writes never reach the tracker');

    // 2) Confirm: the sub-issue is created under ENG-1 and ENG-1 moves to In Progress.
    c = await collect(s.ledger, s.trackers);
    let r = await apply(s.ledger, s.trackers, c, () => true);
    assert.equal(r.failed.length, 0, JSON.stringify(r.failed));
    const created = [...s.lin.issues.values()].find(i => i.parent === 'lin-1');
    assert.equal(created.title, 'Write the CSV serializer');
    assert.match(created.description, /Sub-task of "ENG-1 Add CSV export"/);
    assert.equal(s.ledger.get(sub.id).sync.link.id, created.id, 'the local sub-task is now linked to its sub-issue');
    assert.equal(s.lin.stateName(s.lin.issues.get('lin-1').state), 'In Progress');

    // 3) Agent finishes: run with cost, verified checks, review, PR.
    await s.ledger.addRun(s.id, { id: 'r1', agent: 'claude', model: 'sonnet', cwd: s.root, startedAt: new Date().toISOString(), outcome: 'review', costUsd: 0.42, costSource: 'reported', tokens: { input: 100, output: 2000, cacheRead: 50000, cacheWrite: 900 } });
    await s.ledger.setVerification(s.id, { at: '2026-11-27T10:00:00.000Z', by: 'auto', cwd: s.root, fingerprint: 'f', configHash: 'h', checks: [{ command: 'npm test', exitCode: 0, passed: true, durationMs: 2100 }], changedFiles: ['src/csv.js'], protectedViolations: [] });
    await s.ledger.setStatus(s.id, 'review', 'agent');
    await s.ledger.update(s.id, { prUrl: 'https://github.com/o/r/pull/7', branch: 'task/abc-csv' });
    c = await collect(s.ledger, s.trackers, [s.id]);
    const kinds = allOps(c).map(o => o.kind).sort();
    assert.deepEqual(kinds, ['comment', 'link_pr', 'set_state']);
    r = await apply(s.ledger, s.trackers, c, () => true);
    assert.equal(s.lin.stateName(s.lin.issues.get('lin-1').state), 'In Review');
    assert.deepEqual(s.lin.attachments[0], { id: 'lin-1', url: 'https://github.com/o/r/pull/7', t: 'Pull request' });
    const report = s.lin.comments.at(-1).body;
    assert.match(report, /Ready for review: ENG-1 Add CSV export/);
    assert.match(report, /\$0\.42/);
    assert.match(report, /✅ `npm test`/);
    assert.match(report, /\[x\] Export has a header row/);
    assert.match(report, /PR:\*\* https:\/\/github\.com\/o\/r\/pull\/7/);

    // 4) Idempotent: a second sync writes nothing new.
    c = await collect(s.ledger, s.trackers, [s.id]);
    assert.deepEqual(allOps(c), [], 'each report/status/link is written once');

    // 5) Done: issue completed + done report; the sub-issue follows its task too.
    await s.ledger.setStatus(sub.id, 'done', 'user');
    await s.ledger.setStatus(s.id, 'done', 'user', undefined, { override: 'test' });
    c = await collect(s.ledger, s.trackers);
    await apply(s.ledger, s.trackers, c, () => true);
    assert.equal(s.lin.stateName(s.lin.issues.get('lin-1').state), 'Done');
    assert.equal(s.lin.stateName(created.state), 'Done');
    assert.ok(s.lin.comments.some(x => x.issueId === 'lin-1' && /### Done: ENG-1/.test(x.body)), 'done report on the parent');
    assert.ok(s.lin.comments.some(x => x.issueId === created.id && /### Done: ENG-2 Write the CSV serializer/.test(x.body)), 'and on the sub-issue (its title took the tracker form)');
    assert.ok(s.task().log.some(l => /Synced to Linear: Link PR/.test(l.text)));
    assert.ok(s.lin.calls.every(x => x.auth === 'lin_test_key'));
  } finally { await s.lin.close(); }
});

test('pull + conflicts: tracker wins for title/owner; both-sides edits and closes are surfaced, never overwritten', async () => {
  const s = await linearSetup();
  try {
    await apply(s.ledger, s.trackers, await collect(s.ledger, s.trackers), () => true); // baseline
    assert.equal(s.task().sync.remote.title, 'ENG-1 Add CSV export');

    s.lin.issues.get('lin-1').title = 'Add CSV and TSV export';
    s.lin.issues.get('lin-1').assignee = 'Priya';
    let c = await collect(s.ledger, s.trackers);
    assert.deepEqual(c.plans[0].pulls.map(p => [p.field, p.to]), [['title', 'ENG-1 Add CSV and TSV export'], ['owner', 'Priya']]);
    await apply(s.ledger, s.trackers, c, () => true);
    assert.equal(s.task().title, 'ENG-1 Add CSV and TSV export');
    assert.equal(s.task().owner, 'Priya');

    // Both sides edit the title → conflict; local title kept; reported once; still detectable next time.
    await s.ledger.update(s.id, { title: 'ENG-1 CSV export (local wording)' });
    s.lin.issues.get('lin-1').title = 'CSV export v2';
    c = await collect(s.ledger, s.trackers);
    assert.equal(c.plans[0].conflicts[0].field, 'title');
    assert.equal(c.plans[0].pulls.length, 0);
    await apply(s.ledger, s.trackers, c, () => true);
    assert.equal(s.task().title, 'ENG-1 CSV export (local wording)', 'not overwritten');
    await apply(s.ledger, s.trackers, await collect(s.ledger, s.trackers), () => true);
    assert.equal(s.task().sync.conflicts.length, 1, 'conflict persists until resolved');
    assert.equal(s.task().log.filter(l => /Sync conflict \(title\)/.test(l.text)).length, 1, 'logged once');
    const r = sync.resolveConflict(s.task(), 'title', 'remote');
    await s.ledger.update(s.id, { sync: r.sync, title: r.title });
    assert.equal(s.task().title, 'ENG-1 CSV export v2');
    c = await collect(s.ledger, s.trackers);
    assert.equal(c.plans[0].conflicts.length, 0, 'resolved');

    // Closed in the tracker while open here → conflict, and no status write fights it.
    await s.ledger.setStatus(s.id, 'running', 'agent');
    s.lin.issues.get('lin-1').state = 's-cancel';
    c = await collect(s.ledger, s.trackers);
    assert.equal(c.plans[0].conflicts[0].field, 'state');
    assert.ok(!c.plans[0].ops.some(o => o.kind === 'set_state'), 'ledger state not pushed over a tracker close');
    assert.equal(s.task().status, 'running', 'and not applied locally either');
  } finally { await s.lin.close(); }
});

test('Linear: bad key and missing issue are errors per task, not crashes', async () => {
  const s = await linearSetup();
  try {
    const bad = { linear: linearTracker(linearGql('wrong', s.lin.url)) };
    const c = await collect(s.ledger, bad);
    assert.match(c.errors[0].error, /Authentication required/);
    assert.deepEqual((await collect(s.ledger, {})).skipped, [s.id], 'not connected → skipped');
  } finally { await s.lin.close(); }
});

test('GitHub: status maps to close/not-planned, sub-issues use the REST id, reports are comments', async () => {
  const calls = [];
  const issue = { number: 12, id: 9912, html_url: 'https://github.com/o/r/issues/12', title: 'Fix login', state: 'open', assignees: [{ login: 'shivam' }], updated_at: 'x' };
  const gh = async (args, input) => {
    const [, , method, , , p] = args;
    calls.push({ method, p, body: input ? JSON.parse(input) : undefined });
    if (method === 'GET') return { code: 0, stdout: JSON.stringify(issue), stderr: '' };
    if (method === 'POST' && p === 'repos/o/r/issues') return { code: 0, stdout: JSON.stringify({ number: 13, id: 9913, html_url: 'https://github.com/o/r/issues/13' }), stderr: '' };
    if (p.endsWith('/sub_issues')) return { code: 1, stdout: '', stderr: 'HTTP 404' }; // sub-issues not enabled → falls back to a comment
    return { code: 0, stdout: '{}', stderr: '' };
  };
  const root = tmp('apm-gh-');
  const ledger = new Ledger(path.join(root, '.agentic-pm', 'tasks.json'));
  await ledger.load();
  const t = await ledger.add({ title: 'Fix login', owner: 'shivam', source: { type: 'github', number: 12, url: 'https://github.com/o/r/issues/12' } });
  await ledger.add({ title: 'Add a regression test', source: { type: 'subtask', parentId: t.id } });
  const trackers = { github: githubTracker(gh) };
  await ledger.setStatus(t.id, 'running');
  let c = await collect(ledger, trackers);
  assert.deepEqual(allOps(c).map(o => o.kind), ['create_subtask'], 'GitHub has no "in progress" state to push');
  await apply(ledger, trackers, c, () => true);
  assert.deepEqual(calls.filter(x => x.method === 'POST').map(x => x.p), ['repos/o/r/issues', 'repos/o/r/issues/12/sub_issues', 'repos/o/r/issues/12/comments']);
  assert.equal(calls.find(x => x.p.endsWith('/sub_issues')).body.sub_issue_id, 9913);
  await ledger.setStatus(t.id, 'cancelled');
  c = await collect(ledger, trackers, [t.id]);
  await apply(ledger, trackers, c, () => true);
  assert.deepEqual(calls.find(x => x.method === 'PATCH').body, { state: 'closed', state_reason: 'not_planned' });
  assert.equal(sync.repoFromUrl('https://github.com/a/b/pull/3'), 'a/b');
});

test('evidence summary: criteria, checks, protected paths, override, per-run cost; PR closes the issue', () => {
  const t = normalizeTask({ title: 'Fix sum', status: 'review', branch: 'task/x', protectedPaths: ['test/**'], checks: ['npm test'],
    spec: { goal: 'sum adds', acceptanceCriteria: [{ id: 'a', text: 'adds', verifiedBy: 'agent-evidence', status: 'met', evidence: 'src/sum.js:1' }, { id: 'b', text: 'reviewed', verifiedBy: 'reviewer', status: 'pending' }] },
    runs: [{ id: 'r', agent: 'codex', model: 'gpt-5.5', cwd: '/', startedAt: 'x', outcome: 'review', costUsd: 0.031, costSource: 'estimate', tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } }],
    verification: { at: '2026-11-27T10:00:00Z', by: 'u', cwd: '/', fingerprint: 'f', configHash: 'h', checks: [{ command: 'npm test', exitCode: 1, passed: false, durationMs: 500 }], changedFiles: ['a', 'b'], protectedViolations: ['test/x.js'] },
  });
  const md = sync.evidenceMarkdown(t, { closes: 'Closes #12' });
  for (const re of [/\[x\] adds _\(agent evidence\)_/, /src\/sum\.js:1/, /\[ \] reviewed/, /❌ `npm test` \(exit 1\)/, /protected files changed: `test\/x\.js`/, /2 file\(s\) changed/, /~\$0\.031/, /codex \(gpt-5\.5\): review/, /Closes #12/]) assert.match(md, re);
});

// ---------- spec imports ----------

const KIRO = `# Implementation Plan

- [ ] 1. Set up project structure
  - Create directories for models and services
  - _Requirements: 1.1_

- [ ] 2. Implement data models
- [ ] 2.1 Create the **Task** model
  - Validation rules
  - _Requirements: 2.1, 3.3_
- [x] 2.2 Write model tests

- [ ] 3. Wire the API
`;
const SPECKIT = `# Tasks: Sign-up

## Phase 1: Setup
- [ ] T001 Create project structure
- [ ] T002 [P] Configure linting in .eslintrc
- [ ] T003 [P] Configure formatting

## Phase 3: User Story 1 - Sign up (Priority: P1)
- [ ] T010 [P] [US1] Contract test POST /api/users in tests/contract/test_users.py
- [x] T011 [US1] Implement POST /api/users in src/api/users.py
`;
const TM = JSON.stringify({ master: { tasks: [
  { id: 1, title: 'Init repo', description: 'Scaffold', status: 'done', dependencies: [], priority: 'high', testStrategy: 'repo builds' },
  { id: 2, title: 'Auth', description: 'Login', details: 'JWT', status: 'pending', dependencies: [1], priority: 'medium',
    subtasks: [{ id: 1, title: 'Token issue', dependencies: [] }, { id: 2, title: 'Token verify', dependencies: [1, '1'] }] },
  { id: 3, title: 'Later', status: 'deferred', dependencies: [2, 99] },
] } });

test('spec parsers: Kiro, Spec Kit, Task Master — ids, order, parallel markers, subtasks, status', () => {
  const k = spec.parseKiro(KIRO);
  assert.deepEqual(k.map(t => t.ref), ['1', '2', '2.1', '2.2', '3']);
  assert.equal(k[2].title, 'Create the Task model');
  assert.deepEqual(k[2].labels, ['req 2.1', 'req 3.3']);
  assert.match(k[0].description, /Create directories/);
  assert.equal(k[3].status, 'done');
  assert.deepEqual(k.find(t => t.ref === '2').dependsOn.sort(), ['1', '2.1', '2.2']);
  assert.deepEqual(k.find(t => t.ref === '2.1').dependsOn, ['1']);
  assert.deepEqual(k.find(t => t.ref === '3').dependsOn, ['2']);

  assert.equal(spec.detectMarkdownFormat(SPECKIT), 'speckit');
  assert.equal(spec.detectMarkdownFormat(KIRO), 'kiro');
  const s = spec.parseSpecKit(SPECKIT);
  const by = r => s.find(t => t.ref === r);
  assert.deepEqual(by('T002').dependsOn, ['T001']);
  assert.deepEqual(by('T003').dependsOn, ['T001'], '[P] tasks run alongside each other');
  assert.deepEqual(by('T010').dependsOn.sort(), ['T001', 'T002', 'T003'], 'a story starts after the earlier phases finish');
  assert.deepEqual(by('T011').dependsOn.sort(), ['T001', 'T002', 'T003', 'T010'], 'sequential task waits for the group');
  assert.equal(by('T010').title, 'Contract test POST /api/users in tests/contract/test_users.py');
  assert.ok(by('T010').labels.includes('US1'));
  assert.equal(by('T010').priority, 'high');
  assert.equal(by('T011').status, 'done');

  const m = spec.knownDeps(spec.parseTaskMaster(TM));
  const tm = r => m.find(t => t.ref === r);
  assert.equal(tm('1').status, 'done'); assert.deepEqual(tm('1').criteria, ['repo builds']);
  assert.deepEqual(tm('2').dependsOn.sort(), ['1', '2.1', '2.2']);
  assert.deepEqual(tm('2.2').dependsOn.sort(), ['1', '2.1'], 'numeric = sibling subtask, string kept as task id');
  assert.deepEqual(tm('3').dependsOn, ['2'], 'unknown ref 99 dropped');
  assert.equal(tm('3').status, 'backlog');
  assert.equal(tm('2').description, 'Login\n\nJWT');
});

test('spec import into the ledger: dependencies resolved, design linked, re-import is idempotent', async () => {
  const root = tmp('apm-spec-');
  fs.mkdirSync(path.join(root, '.kiro/specs/todo-app'), { recursive: true });
  fs.writeFileSync(path.join(root, '.kiro/specs/todo-app/tasks.md'), KIRO);
  fs.writeFileSync(path.join(root, '.kiro/specs/todo-app/design.md'), '# Design');
  const ledger = new Ledger(path.join(root, '.agentic-pm', 'tasks.json'));
  await ledger.load();
  const rel = '.kiro/specs/todo-app/tasks.md';
  const r1 = await spec.importSpecFile(ledger, root, rel, 'kiro');
  assert.deepEqual(r1, { added: 5, skipped: 0 });
  const byRef = ref => ledger.tasks.find(t => t.source.ref === ref);
  assert.deepEqual(byRef('2').dependsOn.sort(), [byRef('1').id, byRef('2.1').id, byRef('2.2').id].sort());
  assert.equal(byRef('2.1').source.line, 8);
  assert.equal(byRef('2.1').spec.design, 'See .kiro/specs/todo-app/design.md');
  assert.ok(byRef('2.1').labels.includes('kiro'));
  fs.appendFileSync(path.join(root, rel), '- [ ] 4. Deploy\n');
  const r2 = await spec.importSpecFile(ledger, root, rel, 'kiro');
  assert.deepEqual(r2, { added: 1, skipped: 5 });
  assert.deepEqual(byRef('4').dependsOn, [byRef('3').id], 'new task depends on an already-imported one');
});

test('spec parsers on real tool output: Spec Kit (specify 0.x /speckit-tasks) and Task Master 0.43 CLI', () => {
  const fx = n => fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8');
  const md = fx('speckit-tasks.md');
  assert.equal(spec.detectMarkdownFormat(md), 'speckit');
  const s = spec.knownDeps(spec.parseSpecKit(md));
  const by = r => s.find(t => t.ref === r);
  assert.equal(s.length, 26);
  assert.deepEqual([by('T001').priority, by('T007').priority, by('T012').priority, by('T017').priority], ['medium', 'high', 'medium', 'low'], 'P1/P2/P3 from the phase heading, despite the 🎯 MVP suffix and ### sections');
  assert.ok(by('T007').labels.includes('US1') && by('T007').labels.includes('User Story 1 - Add two numbers'));
  assert.ok(by('T003').labels.includes('Foundational'));
  const foundationalTail = by('T007').dependsOn.slice().sort();
  assert.deepEqual(by('T012').dependsOn.slice().sort(), foundationalTail, 'US2 starts after Foundational, not after US1');
  assert.deepEqual(by('T017').dependsOn.slice().sort(), foundationalTail, 'US3 too');
  assert.ok(!by('T012').dependsOn.includes('T011'));
  for (const r of ['T011', 'T016', 'T022']) assert.ok(by('T023').dependsOn.includes(r), `Polish waits for story end ${r}`);
  assert.ok(by('T010').dependsOn.includes('T004') && by('T010').dependsOn.includes('T009'), '(depends on T004, T009)');
  assert.ok(!/depends on/.test(by('T010').title));
  assert.ok(by('T004').title.length <= 91 && by('T004').title.endsWith('…'));
  assert.match(by('T004').description, /Object\.hasOwn/);
  assert.equal(by('T001').dependsOn.length, 0);

  const m = spec.knownDeps(spec.parseTaskMaster(fx('taskmaster-tasks.json')));
  const tm = r => m.find(t => t.ref === r);
  assert.deepEqual(m.map(t => t.ref), ['1', '1.1', '1.2', '2', '3']);
  assert.equal(tm('1.1').status, 'done');
  assert.deepEqual(tm('1.2').dependsOn, ['1.1'], 'string "1.1" subtask dependency');
  assert.deepEqual(tm('1').dependsOn.sort(), ['1.1', '1.2']);
  assert.deepEqual(tm('3').dependsOn.sort(), ['1', '2']);
  assert.equal(tm('3').status, 'backlog');
  assert.equal(tm('1').priority, 'high');
});

test('Linear: review falls back to the In Progress state when the team has no In Review state', async () => {
  const { linearTracker } = require('../out/trackers.js');
  const states = [
    { id: 's-back', name: 'Backlog', type: 'backlog', position: 0 }, { id: 's-todo', name: 'Todo', type: 'unstarted', position: 1 },
    { id: 's-prog', name: 'In Progress', type: 'started', position: 2 }, { id: 's-done', name: 'Done', type: 'completed', position: 3 },
  ];
  let set;
  const gql = async (query, v) => {
    if (/issueUpdate/.test(query)) { set = v.s; return { issueUpdate: { success: true } }; }
    if (/team\(id:/.test(query)) return { team: { states: { nodes: states } } };
    return { issue: { team: { id: 't1' } } };
  };
  await linearTracker(gql).apply({ kind: 'set_state', taskId: 't', ref: { tracker: 'linear', id: 'i1' }, to: 'review', status: 'review' });
  assert.equal(set, 's-prog');
});
