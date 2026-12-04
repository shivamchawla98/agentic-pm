// Local usage report (PRD §11 success metrics) for dogfooding and design partners. Pure: computed from the
// ledger alone, nothing is sent anywhere. The output is anonymous by construction: counts, rates and
// durations only — no task titles, descriptions, paths, URLs, names, prompts or review text.
import { AgentId, Status, Task } from './schema';

export interface UsageOptions {
  /** Only activity at or after this time (ISO). Undefined = all time. */
  since?: string;
  now?: string;
}

export interface UsageReport {
  period: { since?: string; until: string; days?: number };
  tasks: {
    total: number; created: number; byStatus: Partial<Record<Status, number>>;
    withChecks: number; withProtectedPaths: number; withCriteria: number; withBudget: number;
  };
  done: { total: number; viaEvidence: number; viaOverride: number; overrideRate?: number };
  runs: {
    total: number; byAgent: Partial<Record<AgentId, number>>; agentsUsed: number;
    reachedReview: number; failed: number; stoppedAtBudget: number; stoppedByUser: number;
    headless: number; terminal: number;
  };
  reviews: {
    decided: number; accepted: number; changesRequested: number; rejected: number;
    acceptRate?: number; medianHoursToDecision?: number;
  };
  cost: { totalUsd: number; reportedUsd: number; estimatedUsd: number; runsWithCost: number; medianUsdPerAcceptedTask?: number };
  sync: { linkedTasks: number; github: number; linear: number; pullRequests: number; reportsPosted: number };
  activeDays: number;
}

const STATUS_LINE = /^Status (\w+) → (\w+) \(by ([^)]+)\)(?:: (.*))?$/;

const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const rate = (n: number, d: number) => (d ? n / d : undefined);
const inc = <K extends string>(o: Partial<Record<K, number>>, k: K) => { o[k] = (o[k] ?? 0) + 1; };

export function usageReport(tasks: Task[], opts: UsageOptions = {}): UsageReport {
  const until = opts.now ?? new Date().toISOString();
  const since = opts.since;
  const inPeriod = (at?: string) => !!at && (!since || at >= since) && at <= until;
  const days = new Set<string>();
  const seen = (at?: string) => { if (inPeriod(at)) days.add(at!.slice(0, 10)); };

  const r: UsageReport = {
    period: { since, until, days: since ? Math.round((Date.parse(until) - Date.parse(since)) / 86_400_000) : undefined },
    tasks: { total: tasks.length, created: 0, byStatus: {}, withChecks: 0, withProtectedPaths: 0, withCriteria: 0, withBudget: 0 },
    done: { total: 0, viaEvidence: 0, viaOverride: 0 },
    runs: { total: 0, byAgent: {}, agentsUsed: 0, reachedReview: 0, failed: 0, stoppedAtBudget: 0, stoppedByUser: 0, headless: 0, terminal: 0 },
    reviews: { decided: 0, accepted: 0, changesRequested: 0, rejected: 0 },
    cost: { totalUsd: 0, reportedUsd: 0, estimatedUsd: 0, runsWithCost: 0 },
    sync: { linkedTasks: 0, github: 0, linear: 0, pullRequests: 0, reportsPosted: 0 },
    activeDays: 0,
  };
  const decisionHours: number[] = [];
  const acceptedCost: number[] = [];

  for (const t of tasks) {
    inc(r.tasks.byStatus, t.status);
    if (inPeriod(t.createdAt)) { r.tasks.created++; seen(t.createdAt); }
    if (t.checks.length) r.tasks.withChecks++;
    if (t.protectedPaths.length) r.tasks.withProtectedPaths++;
    if (t.spec.acceptanceCriteria.length) r.tasks.withCriteria++;
    if (t.budget?.maxUsd !== undefined || t.budget?.maxTurns !== undefined) r.tasks.withBudget++;

    for (const run of t.runs) {
      if (!inPeriod(run.startedAt)) continue;
      seen(run.startedAt);
      r.runs.total++;
      inc(r.runs.byAgent, run.agent);
      if (run.mode === 'headless') r.runs.headless++; else if (run.mode === 'terminal') r.runs.terminal++;
      if (run.outcome === 'failed') r.runs.failed++;
      if (run.exitReason === 'budget') r.runs.stoppedAtBudget++;
      if (run.exitReason === 'stopped') r.runs.stoppedByUser++;
      if (typeof run.costUsd === 'number') {
        r.cost.runsWithCost++;
        r.cost.totalUsd += run.costUsd;
        if (run.costSource === 'estimate') r.cost.estimatedUsd += run.costUsd; else r.cost.reportedUsd += run.costUsd;
      }
    }

    // Review rounds from the status log: entering review, then the human decision that leaves it.
    let enteredReview: string | undefined;
    let accepted = false;
    t.log.forEach((e, i) => {
      const m = STATUS_LINE.exec(e.text);
      if (!m) return;
      const [, from, to, by, note = ''] = m;
      if (to === 'review') {
        enteredReview = e.at;
        if (inPeriod(e.at)) { r.runs.reachedReview++; seen(e.at); }
        return;
      }
      if (to === 'done' && inPeriod(e.at)) {
        seen(e.at);
        r.done.total++;
        // The ledger logs "Done override by …" right before the status change it allows.
        if (/^Done override by /.test(t.log[i - 1]?.text ?? '')) r.done.viaOverride++;
        else r.done.viaEvidence++;
      }
      if (from !== 'review' || by !== 'user' || !inPeriod(e.at)) { if (from === 'review') enteredReview = undefined; return; }
      const kind = to === 'done' ? 'accepted'
        : to === 'failed' && /^Rejected/.test(note) ? 'rejected'
        : to === 'running' && /review feedback/.test(note) ? 'changesRequested' : undefined;
      if (kind) {
        r.reviews.decided++;
        r.reviews[kind]++;
        if (kind === 'accepted') accepted = true;
        if (enteredReview) decisionHours.push((Date.parse(e.at) - Date.parse(enteredReview)) / 3_600_000);
      }
      enteredReview = undefined;
    });
    if (accepted) acceptedCost.push(t.runs.reduce((s, x) => s + (x.costUsd ?? 0), 0));

    const linked = t.sync?.link?.tracker ?? (t.source.type === 'github' ? 'github' : t.source.type === 'external' && t.source.provider === 'linear' ? 'linear' : undefined);
    if (linked) { r.sync.linkedTasks++; r.sync[linked]++; }
    if (t.prUrl) r.sync.pullRequests++;
    r.sync.reportsPosted += t.sync?.reported?.length ?? 0;
  }

  r.runs.agentsUsed = Object.keys(r.runs.byAgent).filter(a => a !== 'manual').length;
  r.done.overrideRate = rate(r.done.viaOverride, r.done.total);
  r.reviews.acceptRate = rate(r.reviews.accepted, r.reviews.decided);
  r.reviews.medianHoursToDecision = median(decisionHours);
  r.cost.medianUsdPerAcceptedTask = median(acceptedCost);
  r.activeDays = days.size;
  return r;
}

const pct = (x?: number) => (x === undefined ? '—' : `${Math.round(x * 100)}%`);
const usd = (x: number) => `$${x.toFixed(2)}`;
const hours = (h?: number) => (h === undefined ? '—' : h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`);
const check = (ok: boolean | undefined) => (ok === undefined ? '—' : ok ? '✅' : '⚠️');

/** Markdown for sharing: a readable summary against the PRD targets, then the raw numbers as JSON. */
export function usageMarkdown(r: UsageReport, meta: { extensionVersion?: string } = {}): string {
  const period = r.period.since ? `last ${r.period.days} days (${r.period.since.slice(0, 10)} to ${r.period.until.slice(0, 10)})` : `all time, to ${r.period.until.slice(0, 10)}`;
  const L: string[] = [
    '# Agentic PM usage report',
    '',
    `Period: ${period} · active days: ${r.activeDays}${meta.extensionVersion ? ` · version ${meta.extensionVersion}` : ''}`,
    '',
    '> Generated locally from `.agentic-pm/tasks.json`. It contains only counts, rates and durations: no task titles,',
    '> descriptions, file paths, URLs, names, prompts or review text. Nothing was sent anywhere; share it only if you want to.',
    '',
    '## Against the targets',
    '',
    '| Metric | Value | Target |  |',
    '|---|---|---|---|',
    `| Review decisions that were Accept | ${pct(r.reviews.acceptRate)} (${r.reviews.accepted} of ${r.reviews.decided} decisions) | > 60% | ${check(r.reviews.acceptRate === undefined ? undefined : r.reviews.acceptRate > 0.6)} |`,
    `| Tasks reaching Done by override instead of evidence | ${pct(r.done.overrideRate)} (${r.done.viaOverride} of ${r.done.total}) | < 15% | ${check(r.done.overrideRate === undefined ? undefined : r.done.overrideRate < 0.15)} |`,
    `| Median time from "agent done" to your decision | ${hours(r.reviews.medianHoursToDecision)} | trending down | |`,
    `| Different agents used | ${r.runs.agentsUsed} | ≥ 2 | ${check(r.runs.total ? r.runs.agentsUsed >= 2 : undefined)} |`,
    `| Tracker sync in use | ${r.sync.linkedTasks ? 'yes' : 'no'} (${r.sync.linkedTasks} linked tasks) | | |`,
    '',
    '## Tasks',
    '',
    `- ${r.tasks.total} on the board, ${r.tasks.created} created in this period`,
    `- by status: ${Object.entries(r.tasks.byStatus).map(([s, n]) => `${s} ${n}`).join(', ') || '—'}`,
    `- with checks ${r.tasks.withChecks} · protected paths ${r.tasks.withProtectedPaths} · acceptance criteria ${r.tasks.withCriteria} · budget ${r.tasks.withBudget}`,
    '',
    '## Agent runs',
    '',
    `- ${r.runs.total} runs: ${Object.entries(r.runs.byAgent).map(([a, n]) => `${a} ${n}`).join(', ') || '—'} (headless ${r.runs.headless}, terminal ${r.runs.terminal})`,
    `- reached review ${r.runs.reachedReview} · failed ${r.runs.failed} · stopped at budget ${r.runs.stoppedAtBudget} · stopped by you ${r.runs.stoppedByUser}`,
    `- review decisions: accepted ${r.reviews.accepted} · changes requested ${r.reviews.changesRequested} · rejected ${r.reviews.rejected}`,
    '',
    '## Cost',
    '',
    `- ${usd(r.cost.totalUsd)} across ${r.cost.runsWithCost} runs with a cost (${usd(r.cost.estimatedUsd)} of it estimated from tokens)`,
    `- median per accepted task: ${r.cost.medianUsdPerAcceptedTask === undefined ? '—' : usd(r.cost.medianUsdPerAcceptedTask)}`,
    '',
    '## Trackers',
    '',
    `- linked tasks: GitHub ${r.sync.github}, Linear ${r.sync.linear} · pull requests ${r.sync.pullRequests} · reports posted ${r.sync.reportsPosted}`,
    '',
    '## Raw numbers',
    '',
    '```json',
    JSON.stringify({ ...r, extensionVersion: meta.extensionVersion }, null, 2),
    '```',
    '',
  ];
  return L.join('\n');
}
