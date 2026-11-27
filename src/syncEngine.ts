// Runs two-way sync against the ledger (PRD R21). No vscode import: the extension supplies trackers and the
// confirmation step; tests supply fakes. Two phases so nothing is written outward before the user says so:
//   collect() — fetch every linked task's issue and plan pulls, conflicts and writes
//   apply()   — apply the pulls locally and perform only the accepted writes, then record sync state.
import { Ledger } from './ledger';
import { Task, TrackerRef } from './schema';
import { Tracker } from './trackers';
import { TaskPlan, TrackerIssue, SyncOp, planTask, trackerRef, afterSync, describeOp } from './sync';

export type Trackers = Partial<Record<TrackerRef['tracker'], Tracker>>;
export interface CollectedPlan extends TaskPlan { remote: TrackerIssue; }
export interface Collected { plans: CollectedPlan[]; errors: { taskId: string; error: string }[]; skipped: string[]; }

/** Linked tasks, optionally limited to some ids. Tasks whose tracker is not connected are reported as skipped. */
export async function collect(ledger: Ledger, trackers: Trackers, only?: string[]): Promise<Collected> {
  const out: Collected = { plans: [], errors: [], skipped: [] };
  for (const t of ledger.tasks) {
    if (only && !only.includes(t.id)) continue;
    const ref = trackerRef(t);
    if (!ref) continue;
    const tracker = trackers[ref.tracker];
    if (!tracker) { out.skipped.push(t.id); continue; }
    try {
      const remote = await tracker.fetch(ref);
      out.plans.push({ ...planTask(t, ledger.tasks, remote), remote });
    } catch (e: any) {
      out.errors.push({ taskId: t.id, error: String(e?.message ?? e) });
    }
  }
  return out;
}

export function allOps(c: Collected): SyncOp[] { return c.plans.flatMap(p => p.ops); }

export interface Applied { done: SyncOp[]; failed: { op: SyncOp; error: string }[]; pulled: number; conflicts: number; }

/** Applies pulls (local) and the accepted ops (outward). Sub-issues are created first so their links exist. */
export async function apply(ledger: Ledger, trackers: Trackers, c: Collected, accepted: (op: SyncOp) => boolean): Promise<Applied> {
  const res: Applied = { done: [], failed: [], pulled: 0, conflicts: 0 };
  for (const plan of c.plans) {
    const ops = plan.ops.filter(accepted).sort((a, b) => (a.kind === 'create_subtask' ? -1 : 0) - (b.kind === 'create_subtask' ? -1 : 0));
    for (const op of ops) {
      const ref = op.kind === 'create_subtask' ? op.parent : op.ref;
      try {
        const created = await trackers[ref.tracker]!.apply(op);
        res.done.push(op);
        await ledger.addLog(plan.taskId, `Synced to ${ref.tracker === 'github' ? 'GitHub' : 'Linear'}: ${describeOp(op, ledger.tasks)}`);
        if (op.kind === 'create_subtask' && created) {
          const sub = ledger.get(op.taskId);
          if (sub) await ledger.update(sub.id, { sync: { ...(sub.sync ?? {}), link: created, local: { title: sub.title, owner: sub.owner } } });
        }
      } catch (e: any) {
        res.failed.push({ op, error: String(e?.message ?? e) });
        await ledger.addLog(plan.taskId, `Sync failed: ${describeOp(op, ledger.tasks)} — ${String(e?.message ?? e).slice(0, 200)}`);
      }
    }
    const t = ledger.get(plan.taskId);
    if (!t) continue;
    const known = new Set((t.sync?.conflicts ?? []).map(c => `${c.field}:${c.note}`));
    const next = afterSync(t, plan.remote, res.done, plan.pulls, plan.conflicts);
    const patch: Partial<Task> = { sync: next.sync };
    if (next.title !== t.title) patch.title = next.title;
    if (next.owner !== t.owner) patch.owner = next.owner;
    await ledger.update(t.id, patch as any);
    for (const p of plan.pulls) {
      res.pulled++;
      await ledger.addLog(t.id, `From tracker: ${p.field} "${p.from ?? ''}" → "${p.to ?? ''}"`);
    }
    for (const cf of plan.conflicts) {
      res.conflicts++;
      if (known.has(`${cf.field}:${cf.note}`)) continue; // already reported
      await ledger.addLog(t.id, `Sync conflict (${cf.field}): ${cf.note} — here "${cf.local ?? ''}", tracker "${cf.remote ?? ''}"`);
    }
  }
  return res;
}
