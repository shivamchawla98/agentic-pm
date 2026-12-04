// Headless agent runs (PRD R4/R12/R16/R17). Pure Node, unit-tested with fake agents.
// A run's process emits lines → adapter parser → AgentEvent → run tracker, which keeps the run record
// (session, tokens, cost, outcome), enforces the task budget, and sets status for agents without hooks.
import * as fs from 'fs';
import { agentEnv } from './childEnv';
import { spawn } from 'child_process';
import { Ledger } from './ledger';
import { AgentEvent, ADAPTERS, AdapterInfo } from './agents';
import { Tokens, addTokens, estimateCost, PriceTable, remainingBudget, Quota } from './cost';
import { eventsFile } from './hooks';
import { RunRecord, Status } from './schema';

export interface ProcResult { ok: boolean; reason: string; code: number | null; }
export interface StartedProcess { done: Promise<ProcResult>; stop(): void; }

/** Spawns a line-oriented agent (Claude stream-json, Codex --json). stdout lines go to `parse`. */
export function startLineAgent(o: {
  bin: string; args: string[]; cwd: string; env?: Record<string, string>;
  parse: (line: string) => AgentEvent[]; onEvent: (e: AgentEvent) => void;
  onRaw?: (line: string) => void; onStderr?: (s: string) => void;
}): StartedProcess {
  const child = spawn(o.bin, o.args, { cwd: o.cwd, env: agentEnv(o.env), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let buf = '';
  let fatal: string | undefined;
  let ended: AgentEvent | undefined;
  const emit = (e: AgentEvent) => {
    if (e.kind === 'error' && e.fatal) fatal = e.text;
    if (e.kind === 'end') ended = e;
    o.onEvent(e);
  };
  child.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      o.onRaw?.(line);
      for (const e of o.parse(line)) emit(e);
    }
  });
  child.stderr!.on('data', (d: Buffer) => o.onStderr?.(d.toString()));
  let stopped = false;
  const done = new Promise<ProcResult>(resolve => {
    child.on('error', e => { emit({ kind: 'error', text: `${o.bin}: ${e.message}`, fatal: true }); resolve({ ok: false, reason: e.message, code: 127 }); });
    child.on('close', code => {
      if (buf.trim()) { o.onRaw?.(buf); for (const e of o.parse(buf)) emit(e); }
      const endOk = ended?.kind === 'end' ? ended.ok : undefined;
      const ok = !stopped && code === 0 && !fatal && endOk !== false;
      const reason = stopped ? 'stopped' : fatal ? fatal : ended?.kind === 'end' ? ended.reason : code === 0 ? 'exited' : `exit ${code}`;
      resolve({ ok, reason, code });
    });
  });
  return {
    done,
    stop() {
      stopped = true;
      try { process.kill(-child.pid!, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }, 3000).unref();
    },
  };
}

// ---------- applying events to the ledger ----------

export interface TrackerOptions {
  ledger: Ledger;
  root: string;
  taskId: string;
  runId: string;
  agent: AdapterInfo['id'];
  model?: string;
  prices?: PriceTable;
  /** Called when the run's spend reaches the task budget; headless runs pass their stop(). */
  onBudget?: (spentUsd: number, maxUsd: number) => void;
  onQuota?: (q: Quota) => void;
}

const ACTIVE: Status[] = ['running', 'needs_input'];

/**
 * Keeps the run record in step with the agent's events. Status rules for agents without hooks (Codex, ACP):
 * activity → running; a permission request → needs_input; the run ending without request_review →
 * needs_input if it ended cleanly, failed otherwise. Claude's hooks already do this, so for Claude only
 * the final fallback applies (exit while still running → failed). Only the task's latest run moves status.
 */
export class RunTracker {
  private tokens: Tokens | undefined;
  private estimated = 0;
  private budgetHit = false;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private o: TrackerOptions) {}

  private get info() { return ADAPTERS[this.o.agent]; }
  private isCurrent() {
    const t = this.o.ledger.get(this.o.taskId);
    return !!t && t.runs[t.runs.length - 1]?.id === this.o.runId;
  }
  private run(): RunRecord | undefined { return this.o.ledger.get(this.o.taskId)?.runs.find(r => r.id === this.o.runId); }
  private log(entry: object) {
    try { fs.appendFileSync(eventsFile(this.o.root, this.o.taskId, this.o.runId), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'); } catch { /* best effort */ }
  }
  private async move(to: Status, note: string) {
    if (!this.isCurrent()) return;
    const t = this.o.ledger.get(this.o.taskId)!;
    if (t.status !== to) await this.o.ledger.setStatus(t.id, to, this.o.agent, note);
    await this.o.ledger.updateRun(t.id, this.o.runId, { outcome: to === 'running' || to === 'needs_input' || to === 'review' || to === 'failed' ? to : 'ended' });
  }

  /** Events are applied in order even though the ledger writes are async. */
  event(e: AgentEvent): Promise<unknown> {
    this.queue = this.queue.then(() => this.apply(e)).catch(() => undefined);
    return this.queue;
  }
  flushed() { return this.queue; }

  private async apply(e: AgentEvent) {
    const { ledger, taskId, runId } = this.o;
    switch (e.kind) {
      case 'session':
        this.log({ event: 'session', sessionId: e.sessionId });
        await ledger.updateRun(taskId, runId, { sessionId: e.sessionId, ...(e.model && !this.run()?.model ? { model: e.model } : {}) });
        break;
      case 'tool':
        this.log({ event: 'tool', tool: e.name, detail: e.detail });
        if (!this.info.hooks && ledger.get(taskId)?.status === 'needs_input' && e.name !== 'permission') await this.move('running', 'Agent resumed');
        break;
      case 'tool_result':
        if (!e.ok) this.log({ event: 'tool_failed', tool: e.name, detail: e.detail });
        break;
      case 'needs_input':
        this.log({ event: 'needs_input', reason: e.reason });
        if (!this.info.hooks && ledger.get(taskId)?.status === 'running') await this.move('needs_input', e.reason);
        break;
      case 'usage': {
        this.tokens = addTokens(this.tokens, e.tokens);
        const cost = this.o.prices ? estimateCost(this.o.model ?? this.run()?.model, this.tokens, this.o.prices) : undefined;
        const patch: Partial<RunRecord> = { tokens: this.tokens };
        if (typeof cost === 'number') { patch.costUsd = cost; patch.costSource = 'estimate'; this.estimated = cost; }
        await ledger.updateRun(taskId, runId, patch);
        this.checkBudget();
        break;
      }
      case 'cost':
        await ledger.updateRun(taskId, runId, { costUsd: e.costUsd, costSource: 'reported' });
        this.checkBudget();
        break;
      case 'quota':
        this.o.onQuota?.(e.quota);
        break;
      case 'error':
        this.log({ event: 'error', text: e.text, fatal: !!e.fatal });
        break;
      case 'end':
        this.log({ event: 'end', ok: e.ok, reason: e.reason, costUsd: e.costUsd, turns: e.turns });
        const budget = /budget/i.test(e.reason);
        if (budget) this.budgetHit = true;
        await ledger.updateRun(taskId, runId, {
          // Recorded now: Claude's SessionEnd hook can arrive before the process exits.
          ...(budget ? { exitReason: 'budget' } : {}),
          ...(typeof e.costUsd === 'number' ? { costUsd: e.costUsd, costSource: 'reported' as const } : {}),
          ...(e.tokens ? { tokens: e.tokens } : {}),
          ...(typeof e.turns === 'number' ? { turns: e.turns } : {}),
        });
        if (budget && ACTIVE.includes(ledger.get(taskId)?.status as Status)) await this.move('needs_input', 'Stopped at the task budget');
        break;
      case 'text':
        break;
    }
  }

  /** Cost from OpenTelemetry (Claude terminal runs). A reported total, when it arrives, takes precedence. */
  async otel(costUsd: number, tokens: Partial<Tokens>) {
    const r = this.run();
    if (!r || r.costSource === 'reported') return;
    await this.o.ledger.updateRun(this.o.taskId, this.o.runId, {
      costUsd: (r.costSource === 'otel' ? r.costUsd ?? 0 : 0) + costUsd, costSource: 'otel',
      tokens: addTokens(r.costSource === 'otel' ? r.tokens : undefined, tokens),
    });
    this.checkBudget();
  }

  private checkBudget() {
    const t = this.o.ledger.get(this.o.taskId);
    const max = t?.budget?.maxUsd;
    if (!t || typeof max !== 'number' || this.budgetHit) return;
    if (remainingBudget(t)! <= 0) {
      this.budgetHit = true;
      const spent = t.runs.reduce((s, r) => s + (r.costUsd ?? 0), 0);
      void this.o.ledger.addLog(t.id, `Budget reached: $${spent.toFixed(2)} of $${max.toFixed(2)}`);
      this.o.onBudget?.(spent, max);
    }
  }

  /** Process exit. */
  async finish(res: ProcResult) {
    await this.flushed();
    const { ledger, taskId, runId } = this.o;
    const t = ledger.get(taskId);
    if (!t) return;
    const stopped = res.reason === 'stopped' || this.run()?.exitReason === 'stopped';
    if (this.isCurrent() && ACTIVE.includes(t.status)) {
      if (this.budgetHit) await this.move('needs_input', 'Stopped at the task budget');
      else if (stopped) await this.move('needs_input', 'Agent stopped');
      else if (res.ok && !this.info.hooks) await this.move('needs_input', 'Agent finished without requesting review');
      else if (!res.ok) await this.move('failed', `Agent run ended: ${res.reason}`);
    }
    const now = ledger.get(taskId)!;
    await ledger.updateRun(taskId, runId, {
      endedAt: new Date().toISOString(),
      exitReason: this.budgetHit ? 'budget' : stopped ? 'stopped' : res.reason,
      outcome: this.isCurrent() ? (['running', 'needs_input', 'review', 'failed'].includes(now.status) ? now.status as RunRecord['outcome'] : 'ended') : 'ended',
    });
  }
}
