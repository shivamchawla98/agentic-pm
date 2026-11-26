// The ledger: single owner of .agentic-pm/tasks.json. Plain Node (no `vscode`), so the
// extension, the MCP server and tests share it. All writes are serialized and atomic.
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import {
  Task, Status, Priority, TaskSource, AcceptanceCriterion, MemoryKind, MEMORY_KINDS, RunRecord, Verification,
  migrate, serialize, newId, normalizeCriterion,
} from './schema';
import { wouldCycle } from './graph';
import { gate } from './evidence';

export interface NewTask {
  title: string;
  description?: string;
  priority?: Priority;
  status?: Status;
  source?: TaskSource;
  goal?: string;
  acceptanceCriteria?: (string | Partial<AcceptanceCriterion>)[];
  dependsOn?: string[];
  owner?: string;
  labels?: string[];
}

export class LedgerError extends Error {}

export class Ledger extends EventEmitter {
  tasks: Task[] = [];
  private lastWritten = '';
  private writing: Promise<void> = Promise.resolve();

  constructor(readonly file: string) { super(); }

  /** Loads from disk. Migrates v1 files and writes them back as v2. Returns the old version if migrated. */
  async load(): Promise<number | undefined> {
    let text: string;
    try { text = await fs.promises.readFile(this.file, 'utf8'); }
    catch { this.tasks = []; this.emit('change'); return; }
    if (text === this.lastWritten) return; // our own write echoing back through a file watcher
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return; } // mid-write or hand-edit typo: keep current state
    const before = new Map(this.tasks.map(t => [t.id, t.status]));
    const { file, migratedFrom } = migrate(raw);
    this.tasks = file.tasks;
    this.lastWritten = text;
    if (migratedFrom !== undefined) await this.save();
    this.emit('change');
    for (const t of this.tasks) {
      const prev = before.get(t.id);
      if (prev && prev !== t.status) this.emit('status', t, prev, t.status);
    }
    return migratedFrom;
  }

  save(): Promise<void> {
    const text = serialize({ version: 2, tasks: this.tasks });
    this.writing = this.writing.then(async () => {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      this.lastWritten = text;
      await fs.promises.writeFile(tmp, text);
      await fs.promises.rename(tmp, this.file);
    });
    this.emit('change');
    return this.writing;
  }

  get(id: string): Task | undefined { return this.tasks.find(t => t.id === id); }

  require(id: string): Task {
    const t = this.get(id);
    if (!t) throw new LedgerError(`No task with id "${id}"`);
    return t;
  }

  private build(f: NewTask): Task {
    const now = new Date().toISOString();
    return {
      id: newId(),
      title: f.title.trim(),
      description: f.description?.trim() || undefined,
      status: f.status ?? 'ready',
      priority: f.priority ?? 'medium',
      labels: f.labels ?? [],
      createdAt: now,
      updatedAt: now,
      spec: {
        goal: f.goal?.trim() || undefined,
        acceptanceCriteria: (f.acceptanceCriteria ?? []).map(normalizeCriterion).filter(Boolean) as AcceptanceCriterion[],
      },
      dependsOn: [],
      owner: f.owner,
      checks: [],
      protectedPaths: [],
      source: f.source ?? { type: 'manual' },
      memory: [],
      log: [{ at: now, text: 'Created' }],
      runs: [],
    };
  }

  async add(f: NewTask): Promise<Task> {
    const t = this.build(f);
    this.tasks.push(t);
    if (f.dependsOn?.length) this.applyDeps(t, f.dependsOn);
    await this.save();
    return t;
  }

  /**
   * Adds several tasks at once. Items may reference each other by `key` in `dependsOnKeys`
   * (used by plan-from-goal, where the model cannot know ids yet).
   */
  async addMany(items: (NewTask & { key?: string; dependsOnKeys?: string[] })[]): Promise<Task[]> {
    const created = items.map(i => ({ item: i, task: this.build(i) }));
    const byKey = new Map(created.filter(c => c.item.key).map(c => [c.item.key!, c.task.id]));
    this.tasks.push(...created.map(c => c.task));
    for (const { item, task } of created) {
      const deps = [...(item.dependsOn ?? []), ...(item.dependsOnKeys ?? []).map(k => byKey.get(k)).filter(Boolean) as string[]];
      if (deps.length) {
        try { this.applyDeps(task, deps); } catch { /* drop a dependency set that would cycle */ }
      }
    }
    await this.save();
    return created.map(c => c.task);
  }

  private applyDeps(task: Task, deps: string[]) {
    const clean = [...new Set(deps)].filter(d => d !== task.id);
    for (const d of clean) if (!this.get(d)) throw new LedgerError(`Unknown dependency "${d}"`);
    if (wouldCycle(this.tasks, task.id, clean)) throw new LedgerError('That dependency would create a cycle');
    task.dependsOn = clean;
  }

  async setDependsOn(id: string, deps: string[]) {
    const t = this.require(id);
    this.applyDeps(t, deps);
    this.touch(t, `Dependencies set to [${t.dependsOn.join(', ')}]`);
    await this.save();
  }

  async update(id: string, patch: Partial<Omit<Task, 'id' | 'status' | 'dependsOn' | 'createdAt'>>) {
    const t = this.require(id);
    Object.assign(t, patch);
    t.updatedAt = new Date().toISOString();
    await this.save();
    return t;
  }

  /**
   * Changes status. Done is evidence-gated (PRD R10): it is refused unless the recorded evidence passes
   * the gate, or `opts.override` gives a reason, which is logged and kept on the task.
   */
  async setStatus(id: string, status: Status, by = 'user', note?: string, opts: { override?: string } = {}) {
    const t = this.require(id);
    const from = t.status;
    if (from === status) { if (note) { this.touch(t, note); await this.save(); } return t; }
    if (status === 'done') {
      const g = gate(t);
      const reason = opts.override?.trim();
      if (!g.ok && !reason) throw new LedgerError(`Cannot mark Done: ${g.reasons.join('; ')}`);
      if (reason) {
        t.doneOverride = { at: new Date().toISOString(), by, reason };
        this.touch(t, `Done override by ${by}: ${reason}${g.reasons.length ? ` (unmet: ${g.reasons.join('; ')})` : ''}`);
      }
    } else if (from === 'done') {
      t.doneOverride = undefined;
    }
    t.status = status;
    this.touch(t, `Status ${from} → ${status} (by ${by})${note ? `: ${note}` : ''}`);
    await this.save();
    this.emit('status', t, from, status);
    return t;
  }

  async addMemory(id: string, kind: MemoryKind, text: string, author: string) {
    const t = this.require(id);
    if (!MEMORY_KINDS.includes(kind)) throw new LedgerError(`Unknown memory kind "${kind}"`);
    t.memory.push({ at: new Date().toISOString(), author, kind, text: text.trim() });
    t.updatedAt = new Date().toISOString();
    await this.save();
  }

  /** Starts a new attempt. Earlier evidence no longer describes the work, so it is cleared. */
  async addRun(id: string, run: RunRecord) {
    const t = this.require(id);
    t.runs.push(run);
    t.verification = undefined;
    this.touch(t, `Run ${run.id} started (${run.agent}${run.model ? `, ${run.model}` : ''})`);
    await this.save();
  }

  /** Patches a run record; saves only when something actually changed (hooks call this often). */
  async updateRun(id: string, runId: string, patch: Partial<RunRecord>): Promise<RunRecord | undefined> {
    const t = this.require(id);
    const r = t.runs.find(x => x.id === runId);
    if (!r) return undefined;
    const changed = Object.entries(patch).some(([k, v]) => JSON.stringify((r as any)[k]) !== JSON.stringify(v));
    if (!changed) return r;
    Object.assign(r, patch);
    t.updatedAt = new Date().toISOString();
    await this.save();
    return r;
  }

  async setVerification(id: string, v: Verification) {
    const t = this.require(id);
    t.verification = v;
    const failed = v.checks.filter(c => !c.passed).length;
    this.touch(t, `Verified by ${v.by}: ${v.checks.length - failed}/${v.checks.length} checks passed` +
      `${v.protectedViolations.length ? `, ${v.protectedViolations.length} protected file(s) changed` : ''}, ${v.changedFiles.length} file(s) changed`);
    await this.save();
  }

  /** Reviewer confirms (or un-confirms) an acceptance criterion. */
  async confirmCriterion(id: string, criterionId: string, confirmed: boolean, by = 'user') {
    const t = this.require(id);
    const c = t.spec.acceptanceCriteria.find(a => a.id === criterionId);
    if (!c) throw new LedgerError(`No criterion "${criterionId}" on task ${id}`);
    if (!!c.confirmed === confirmed) return;
    c.confirmed = confirmed || undefined;
    this.touch(t, `Criterion ${criterionId} ${confirmed ? 'confirmed' : 'unconfirmed'} by ${by}`);
    await this.save();
  }

  async addLog(id: string, text: string) {
    this.touch(this.require(id), text);
    await this.save();
  }

  async remove(id: string) {
    this.tasks = this.tasks.filter(t => t.id !== id);
    for (const t of this.tasks) t.dependsOn = t.dependsOn.filter(d => d !== id);
    await this.save();
  }

  private touch(t: Task, text: string) {
    const at = new Date().toISOString();
    t.updatedAt = at;
    t.log.push({ at, text });
  }
}
