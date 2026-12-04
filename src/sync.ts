// Two-way tracker sync planning (PRD R21) and the evidence summary used in tracker comments and PR bodies
// (PRD R15). Pure: no vscode, no network. The extension shows the planned writes and applies only what the
// user confirms (or everything, for trackers the user opted into auto-sync).
//
// Rules: the tracker wins for title and owner; the ledger wins for execution state. A field changed on both
// sides since the last sync is a conflict: surfaced, never silently overwritten.
import { Task, Status, TrackerRef, SyncConflict, STATUS_LABEL } from './schema';
import { taskSpend, fmtUsd, costLabel } from './cost';

export interface TrackerIssue {
  id: string;
  number?: number;
  url?: string;
  /** As the board shows it (Linear: "ENG-12 Title"). */
  title: string;
  state: 'open' | 'started' | 'closed' | 'canceled';
  stateName?: string;
  assignee?: string;
  updatedAt?: string;
}

export type RemoteState = 'started' | 'review' | 'done' | 'canceled' | 'open';

export type SyncOp =
  | { kind: 'create_subtask'; taskId: string; parentId: string; parent: TrackerRef; title: string; body: string }
  | { kind: 'set_state'; taskId: string; ref: TrackerRef; to: RemoteState; status: Status }
  | { kind: 'link_pr'; taskId: string; ref: TrackerRef; url: string }
  | { kind: 'comment'; taskId: string; ref: TrackerRef; body: string; key: string };

export interface PullChange { taskId: string; field: 'title' | 'owner'; from?: string; to?: string; }

export interface TaskPlan { taskId: string; ops: SyncOp[]; pulls: PullChange[]; conflicts: SyncConflict[]; }

/** The issue a task is linked to, if any. */
export function trackerRef(task: Task): TrackerRef | undefined {
  if (task.sync?.link) return task.sync.link;
  const s = task.source;
  if (s.type === 'github') return { tracker: 'github', id: String(s.number), number: s.number, url: s.url, repo: repoFromUrl(s.url) };
  if (s.type === 'external' && s.provider === 'linear') return { tracker: 'linear', id: s.id, url: s.url };
  return undefined;
}

export function repoFromUrl(url?: string): string | undefined {
  const m = /github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/\d+/.exec(url ?? '');
  return m?.[1];
}

/** Local status → the tracker state it should be in. GitHub has only open/closed, so it gets done/canceled/open. */
export function remoteStateFor(status: Status, tracker: TrackerRef['tracker']): RemoteState | undefined {
  const m: Partial<Record<Status, RemoteState>> = { running: 'started', needs_input: 'started', review: 'review', done: 'done', cancelled: 'canceled' };
  const to = m[status];
  if (tracker === 'github') return to === 'done' || to === 'canceled' ? to : undefined;
  return to;
}

const ACTIVE_LOCAL: Status[] = ['backlog', 'ready', 'running', 'needs_input', 'review', 'failed'];

/** Plans one linked task's sync against its freshly fetched remote issue. */
export function planTask(task: Task, tasks: Task[], remote: TrackerIssue, now = new Date().toISOString()): TaskPlan {
  const ref = trackerRef(task)!;
  const st = task.sync ?? {};
  const plan: TaskPlan = { taskId: task.id, ops: [], pulls: [], conflicts: [] };
  const conflict = (c: Omit<SyncConflict, 'at'>) => plan.conflicts.push({ ...c, at: now });

  // ---- pull: tracker wins for title/owner, unless both sides changed ----
  const fields: ['title' | 'owner', string | undefined, string | undefined, string | undefined, string | undefined][] = [
    ['title', task.title, remote.title, st.local?.title, st.remote?.title],
    ['owner', task.owner, remote.assignee, st.local?.owner, st.remote?.assignee],
  ];
  for (const [field, local, rem, lastLocal, lastRemote] of fields) {
    if ((local ?? '') === (rem ?? '')) continue;
    if (field === 'owner' && !rem) continue; // unassigned in the tracker: keep the local owner
    if (!st.remote) {
      // First sync: imported tasks start equal; a difference means a local edit since import.
      // Same title with the tracker's identifier in front ("ENG-12 Fix x") is the tracker's form: take it.
      if (field === 'title' && rem && local && rem.endsWith(' ' + local)) plan.pulls.push({ taskId: task.id, field, from: local, to: rem });
      else if (field === 'title') conflict({ field, local, remote: rem, note: 'Title differs from the tracker (first sync)' });
      else plan.pulls.push({ taskId: task.id, field, from: local, to: rem });
      continue;
    }
    const remoteChanged = (rem ?? '') !== (lastRemote ?? '');
    const localChanged = (local ?? '') !== (lastLocal ?? '');
    if (remoteChanged && localChanged) conflict({ field, local, remote: rem, note: `${field === 'title' ? 'Title' : 'Owner'} changed both here and in the tracker` });
    else if (remoteChanged) plan.pulls.push({ taskId: task.id, field, from: local, to: rem });
    // local-only change: the tracker wins for these fields, but we never push them, so it stays a local edit.
  }

  // ---- remote state changes are reported, not applied: the ledger owns execution state ----
  const remoteClosed = remote.state === 'closed' || remote.state === 'canceled';
  const wasClosed = st.remote && (st.remote.state === 'closed' || st.remote.state === 'canceled');
  if (remoteClosed && !wasClosed && ACTIVE_LOCAL.includes(task.status)) {
    conflict({ field: 'state', local: STATUS_LABEL[task.status], remote: remote.stateName ?? remote.state, note: 'Closed in the tracker while the task is still open here' });
  }
  if (!remoteClosed && wasClosed && task.status === 'done') {
    conflict({ field: 'state', local: 'Done', remote: remote.stateName ?? remote.state, note: 'Reopened in the tracker after it was done here' });
  }

  // ---- push: sub-issues, status, PR link, evidence/cost reports ----
  for (const sub of tasks.filter(t => t.source.type === 'subtask' && t.source.parentId === task.id && !trackerRef(t))) {
    plan.ops.push({ kind: 'create_subtask', taskId: sub.id, parentId: task.id, parent: ref, title: sub.title, body: subtaskBody(sub, task) });
  }
  const to = remoteStateFor(task.status, ref.tracker);
  const remoteMatches = to === 'done' ? remote.state === 'closed' : to === 'canceled' ? remote.state === 'canceled' || (ref.tracker === 'github' && remote.state === 'closed') : false;
  if (to && st.pushedStatus !== task.status && !remoteMatches && !plan.conflicts.some(c => c.field === 'state')) {
    plan.ops.push({ kind: 'set_state', taskId: task.id, ref, to, status: task.status });
  }
  if (task.prUrl && st.prLinked !== task.prUrl) plan.ops.push({ kind: 'link_pr', taskId: task.id, ref, url: task.prUrl });
  // Reports describe the task as it will be after this sync's pulls.
  const pulledTitle = plan.pulls.find(p => p.field === 'title')?.to;
  const shown = pulledTitle ? { ...task, title: pulledTitle } : task;
  const key = reportKey(task);
  if (key && !(st.reported ?? []).includes(key)) {
    plan.ops.push({ kind: 'comment', taskId: task.id, ref, key, body: evidenceMarkdown(shown, { heading: key === 'done' ? 'Done' : 'Ready for review' }) });
  }
  return plan;
}

/** One report per review round (keyed by its verification) and one when done. */
export function reportKey(task: Task): string | undefined {
  if (task.status === 'done') return 'done';
  if (task.status === 'review') return `review:${task.verification?.at ?? task.runs.at(-1)?.id ?? 'unverified'}`;
  return undefined;
}

/**
 * New sync state after a sync (pure). Pulls are applied; remote/local snapshots are taken, except for fields
 * still in conflict, whose old snapshots are kept so the conflict stays visible until resolved.
 */
export function afterSync(task: Task, remote: TrackerIssue | undefined, done: SyncOp[], pulls: PullChange[], conflicts: SyncConflict[], now = new Date().toISOString()) {
  const prev = task.sync ?? {};
  const st = { ...prev };
  let title = task.title, owner = task.owner;
  for (const p of pulls) { if (p.field === 'title') title = p.to ?? title; else owner = p.to; }
  const open = new Set(conflicts.map(c => c.field));
  if (remote) {
    st.remote = {
      title: open.has('title') ? prev.remote?.title as string : remote.title,
      assignee: open.has('owner') ? prev.remote?.assignee : remote.assignee,
      state: remote.state, updatedAt: remote.updatedAt,
    };
  }
  st.local = { title: open.has('title') ? prev.local?.title as string : title, owner: open.has('owner') ? prev.local?.owner : owner };
  for (const op of done) {
    if (op.taskId !== task.id) continue;
    if (op.kind === 'set_state') st.pushedStatus = op.status;
    if (op.kind === 'link_pr') st.prLinked = op.url;
    if (op.kind === 'comment') st.reported = [...new Set([...(st.reported ?? []), op.key])];
  }
  st.conflicts = conflicts.length ? conflicts : undefined;
  st.lastSyncAt = now;
  return { sync: st, title, owner };
}

/** Resolves a title/owner conflict: keep the local value, or take the tracker's. Both sides are then in agreement. */
export function resolveConflict(task: Task, field: 'title' | 'owner' | 'state', choice: 'local' | 'remote') {
  const st = { ...(task.sync ?? {}) };
  const c = st.conflicts?.find(x => x.field === field);
  let title = task.title, owner = task.owner;
  if (c && choice === 'remote') { if (field === 'title' && c.remote) title = c.remote; if (field === 'owner') owner = c.remote; }
  if (c && field !== 'state') {
    st.remote = { ...(st.remote ?? { state: 'open' }), ...(field === 'title' ? { title: c.remote ?? '' } : { assignee: c.remote }) } as NonNullable<typeof st.remote>;
    st.local = { ...(st.local ?? { title }), ...(field === 'title' ? { title } : { owner }) };
  }
  st.conflicts = st.conflicts?.filter(x => x.field !== field);
  if (!st.conflicts?.length) st.conflicts = undefined;
  return { sync: st, title, owner };
}

export function describeOp(op: SyncOp, tasks: Task[]): string {
  const t = tasks.find(x => x.id === op.taskId);
  const where = (r: TrackerRef) => `${r.tracker === 'github' ? 'GitHub' : 'Linear'} ${r.number ? '#' + r.number : r.url?.split('/').filter(Boolean).at(-2) ?? r.id}`;
  switch (op.kind) {
    case 'create_subtask': return `Create sub-issue "${op.title}" under ${where(op.parent)}`;
    case 'set_state': return `Set ${where(op.ref)} to ${op.to} ("${t?.title}" is ${STATUS_LABEL[op.status]})`;
    case 'link_pr': return `Link PR ${op.url} on ${where(op.ref)}`;
    case 'comment': return `Comment on ${where(op.ref)}: ${op.key === 'done' ? 'done report' : 'review report'} (criteria, checks, cost)`;
  }
}

// ---------- the evidence summary ----------

function subtaskBody(sub: Task, parent: Task): string {
  const L = [sub.description ?? sub.spec.goal ?? '', ''];
  if (sub.spec.acceptanceCriteria.length) L.push('**Acceptance criteria**', ...sub.spec.acceptanceCriteria.map(c => `- [ ] ${c.text}`), '');
  L.push(`_Sub-task of "${parent.title}", created by Proofboard (task ${sub.id})._`);
  return L.join('\n').trim();
}

/**
 * Markdown for tracker comments and PR bodies: status, criteria with evidence, check results, protected-path
 * result, cost by run. This is the context reviewers say agent PRs lack.
 */
export function evidenceMarkdown(task: Task, opts: { heading?: string; closes?: string } = {}): string {
  const L: string[] = [];
  if (opts.heading) L.push(`### ${opts.heading}: ${task.title}`, '');
  if (task.spec.goal) L.push(`**Goal:** ${task.spec.goal}`, '');
  if (task.branch) L.push(`**Branch:** \`${task.branch}\`${task.prUrl ? ` · **PR:** ${task.prUrl}` : ''}`, '');
  const ac = task.spec.acceptanceCriteria;
  if (ac.length) {
    L.push('**Acceptance criteria**');
    for (const c of ac) {
      const ok = c.verifiedBy === 'check' ? !!task.verification?.checks.length && task.verification.checks.every(x => x.passed)
        : c.verifiedBy === 'reviewer' ? !!c.confirmed : c.status === 'met';
      L.push(`- [${ok ? 'x' : ' '}] ${c.text} _(${c.verifiedBy === 'agent-evidence' ? 'agent evidence' : c.verifiedBy}${c.confirmed ? ', confirmed by reviewer' : ''})_${c.evidence ? `  \n  ${c.evidence.replace(/\n/g, ' ')}` : ''}`);
    }
    L.push('');
  }
  const v = task.verification;
  if (v) {
    L.push(`**Checks** (verified ${v.at.slice(0, 16).replace('T', ' ')} UTC)`);
    for (const c of v.checks) L.push(`- ${c.passed ? '✅' : '❌'} \`${c.command}\`${c.passed ? '' : c.timedOut ? ' (timed out)' : ` (exit ${c.exitCode})`} · ${(c.durationMs / 1000).toFixed(1)}s`);
    if (task.protectedPaths.length) L.push(v.protectedViolations.length ? `- ❌ protected files changed: ${v.protectedViolations.map(f => `\`${f}\``).join(', ')}` : `- ✅ no protected files changed (${task.protectedPaths.map(p => `\`${p}\``).join(', ')})`);
    L.push(`- ${v.changedFiles.length} file(s) changed`, '');
  } else if (task.checks.length) L.push('**Checks:** not verified yet', '');
  if (task.doneOverride) L.push(`**Done by override** (${task.doneOverride.by}): ${task.doneOverride.reason}`, '');
  if (task.runs.length) {
    const sp = taskSpend(task);
    L.push(`**Agent runs:** ${task.runs.length} · **cost** ${sp.estimated ? '~' : ''}${fmtUsd(sp.usd)}${sp.unknownRuns ? ` (+${sp.unknownRuns} run(s) without a cost)` : ''}`);
    for (const r of task.runs) {
      const tok = r.tokens ? ` · ${(r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite).toLocaleString('en-US')} in / ${r.tokens.output.toLocaleString('en-US')} out` : '';
      L.push(`- ${r.agent}${r.model ? ` (${r.model})` : ''}: ${r.outcome}${r.exitReason ? ` (${r.exitReason})` : ''} · ${costLabel(r.costUsd, r.costSource)}${tok}`);
    }
    L.push('');
  }
  if (opts.closes) L.push(opts.closes, '');
  L.push('_Posted by Proofboard._');
  return L.join('\n').trim() + '\n';
}
