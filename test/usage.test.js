// Usage report (PRD §11): metrics from the ledger log, period filtering, and no identifying content.
const test = require('node:test');
const assert = require('node:assert/strict');
const { usageReport, usageMarkdown } = require('../out/usage.js');
const { normalizeTask } = require('../out/schema.js');

const at = (d, h = 0, m = 0) => new Date(Date.UTC(2026, 11, d, h, m)).toISOString();
const log = (d, h, m, text) => ({ at: at(d, h, m), text });

function task(over) {
  return normalizeTask({ id: Math.random().toString(36).slice(2), title: 'SECRET-TITLE fix billing for acme.com', createdAt: at(1), updatedAt: at(1), ...over });
}

const accepted = task({
  checks: ['npm test'], protectedPaths: ['test/**'], spec: { acceptanceCriteria: [{ id: 'a', text: 'works', verifiedBy: 'check' }] },
  budget: { maxUsd: 2 }, prUrl: 'https://github.com/acme/private-repo/pull/7',
  source: { type: 'external', provider: 'linear', id: 'x', url: 'https://linear.app/acme/issue/ACME-1' },
  sync: { reported: ['review:1', 'done'] },
  runs: [
    { id: 'r1', agent: 'claude', cwd: '/Users/someone/acme', startedAt: at(2, 9), outcome: 'review', costUsd: 0.4, costSource: 'reported', mode: 'headless' },
    { id: 'r2', agent: 'claude', cwd: '/Users/someone/acme', startedAt: at(2, 11), outcome: 'review', costUsd: 0.2, costSource: 'reported', mode: 'headless' },
  ],
  log: [
    log(2, 9, 0, 'Status ready → running (by user): Agent started (Claude Code, headless)'),
    log(2, 10, 0, 'Status running → review (by claude): did the thing'),
    log(2, 11, 0, 'Status review → running (by user): Agent resumed with review feedback (Claude Code)'),
    log(2, 12, 0, 'Status running → review (by agent): fixed'),
    log(2, 14, 0, 'Status review → done (by user): Accepted in review'),
  ],
  status: 'done',
});
const rejected = task({
  runs: [{ id: 'r3', agent: 'codex', cwd: '/x', startedAt: at(3, 9), outcome: 'failed', costUsd: 0.1, costSource: 'estimate', mode: 'headless' }],
  log: [
    log(3, 9, 30, 'Status running → review (by codex): done'),
    log(3, 10, 30, 'Status review → failed (by user): Rejected: wrong approach for acme'),
  ],
  status: 'failed',
});
const overridden = task({
  runs: [{ id: 'r4', agent: 'claude', cwd: '/x', startedAt: at(4, 9), outcome: 'ended', exitReason: 'budget', mode: 'terminal' }],
  log: [
    log(4, 10, 0, 'Done override by user: shipped manually (unmet: check failed)'),
    log(4, 10, 0, 'Status needs_input → done (by user)'),
  ],
  status: 'done',
});
const old = task({ createdAt: at(1), runs: [{ id: 'r0', agent: 'acp', cwd: '/x', startedAt: '2026-01-01T00:00:00.000Z', outcome: 'ended' }] });

test('usage report: review decisions, overrides, agents, cost, sync', () => {
  const r = usageReport([accepted, rejected, overridden, old], { since: at(1), now: at(10) });
  assert.equal(r.runs.total, 4, 'the run before the period is excluded');
  assert.deepEqual(r.runs.byAgent, { claude: 3, codex: 1 });
  assert.equal(r.runs.agentsUsed, 2);
  assert.equal(r.runs.reachedReview, 3);
  assert.equal(r.runs.stoppedAtBudget, 1);
  assert.deepEqual([r.runs.headless, r.runs.terminal], [3, 1]);
  assert.deepEqual([r.reviews.accepted, r.reviews.changesRequested, r.reviews.rejected, r.reviews.decided], [1, 1, 1, 3]);
  assert.equal(r.reviews.acceptRate, 1 / 3);
  assert.equal(r.reviews.medianHoursToDecision, 1, 'decisions took 1h, 2h and 1h; agent moves are not decisions');
  assert.deepEqual([r.done.total, r.done.viaEvidence, r.done.viaOverride, r.done.overrideRate], [2, 1, 1, 0.5]);
  assert.ok(Math.abs(r.cost.totalUsd - 0.7) < 1e-9);
  assert.ok(Math.abs(r.cost.estimatedUsd - 0.1) < 1e-9);
  assert.ok(Math.abs(r.cost.medianUsdPerAcceptedTask - 0.6) < 1e-9);
  assert.deepEqual([r.sync.linkedTasks, r.sync.linear, r.sync.pullRequests, r.sync.reportsPosted], [1, 1, 1, 2]);
  assert.deepEqual([r.tasks.withChecks, r.tasks.withProtectedPaths, r.tasks.withCriteria, r.tasks.withBudget], [1, 1, 1, 1]);
  assert.equal(r.activeDays, 4);
});

test('usage report: a period that starts later leaves out earlier activity', () => {
  const r = usageReport([accepted, rejected, overridden], { since: at(3), now: at(10) });
  assert.deepEqual([r.reviews.accepted, r.reviews.rejected, r.done.total], [0, 1, 1]);
  assert.equal(r.runs.total, 2);
});

test('usage markdown: anonymous — no titles, notes, paths, URLs or names', () => {
  const md = usageMarkdown(usageReport([accepted, rejected, overridden, old], { since: at(1), now: at(10) }), { extensionVersion: '9.9.9' });
  for (const leak of ['SECRET', 'acme', 'billing', '/Users', 'someone', 'github.com', 'linear.app', 'wrong approach', 'shipped manually', 'did the thing']) {
    assert.ok(!md.includes(leak), `report leaks "${leak}"`);
  }
  assert.match(md, /Review decisions that were Accept \| 33% \(1 of 3 decisions\)/);
  assert.match(md, /by override instead of evidence \| 50% \(1 of 2\)/);
  assert.match(md, /```json/);
  assert.match(md, /9\.9\.9/);
});

test('usage report: empty board', () => {
  const r = usageReport([], { now: at(10) });
  assert.equal(r.reviews.acceptRate, undefined);
  assert.match(usageMarkdown(r), /\| — \|/);
});
