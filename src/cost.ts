// Cost and quota (PRD R17). Pure Node, unit-tested.
// Sources, best first: the agent's own reported total (Claude `result.total_cost_usd`), Claude Code's
// OpenTelemetry `claude_code.cost.usage` metric (tagged with our task/run ids), and a token × price estimate
// for agents that report tokens only (Codex). Estimates are labeled as such everywhere they are shown.
import { CostSource, RunRecord, Task } from './schema';

export type Tokens = NonNullable<RunRecord['tokens']>;
export const ZERO: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export function addTokens(a: Tokens | undefined, b: Partial<Tokens>): Tokens {
  const x = a ?? ZERO;
  return { input: x.input + (b.input ?? 0), output: x.output + (b.output ?? 0), cacheRead: x.cacheRead + (b.cacheRead ?? 0), cacheWrite: x.cacheWrite + (b.cacheWrite ?? 0) };
}

// ---------- OpenTelemetry (OTLP/HTTP JSON) ----------

export interface OtelDelta { taskId: string; runId: string; costUsd: number; tokens: Partial<Tokens>; }

const attr = (attrs: any[] | undefined, key: string): string | undefined => {
  const a = (attrs ?? []).find(x => x?.key === key);
  const v = a?.value;
  return v ? (v.stringValue ?? (v.intValue !== undefined ? String(v.intValue) : undefined)) : undefined;
};
const num = (p: any): number => Number(p?.asDouble ?? p?.asInt ?? 0) || 0;
const TOKEN_TYPE: Record<string, keyof Tokens> = { input: 'input', output: 'output', cacheRead: 'cacheRead', cacheCreation: 'cacheWrite' };

/**
 * Extracts per-run cost and token deltas from an OTLP metrics export. We ask Claude Code for delta
 * temporality, so values are summed; cumulative points (temporality 2) are ignored rather than double-counted.
 * Only our own resource attributes (task.id, run.id) are read; identity attributes are never stored.
 */
export function parseOtlpMetrics(body: any): OtelDelta[] {
  const out = new Map<string, OtelDelta>();
  for (const rm of body?.resourceMetrics ?? []) {
    const rTask = attr(rm?.resource?.attributes, 'task.id');
    const rRun = attr(rm?.resource?.attributes, 'run.id');
    for (const sm of rm?.scopeMetrics ?? []) {
      for (const m of sm?.metrics ?? []) {
        if (m?.name !== 'claude_code.cost.usage' && m?.name !== 'claude_code.token.usage') continue;
        if (m.sum?.aggregationTemporality === 2) continue;
        for (const p of m.sum?.dataPoints ?? []) {
          const taskId = attr(p.attributes, 'task.id') ?? rTask;
          const runId = attr(p.attributes, 'run.id') ?? rRun;
          if (!taskId || !runId) continue;
          const key = `${taskId}/${runId}`;
          const d = out.get(key) ?? { taskId, runId, costUsd: 0, tokens: {} };
          if (m.name === 'claude_code.cost.usage') d.costUsd += num(p);
          else {
            const k = TOKEN_TYPE[attr(p.attributes, 'type') ?? ''];
            if (k) d.tokens[k] = (d.tokens[k] ?? 0) + num(p);
          }
          out.set(key, d);
        }
      }
    }
  }
  return [...out.values()];
}

/** Env vars that make Claude Code export metrics to the extension, tagged with the task and run. */
export function otelEnv(endpoint: string, token: string, taskId: string, runId: string): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${endpoint}/v1/metrics`,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${token}`,
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta',
    OTEL_METRIC_EXPORT_INTERVAL: '10000',
    OTEL_RESOURCE_ATTRIBUTES: `task.id=${taskId},run.id=${runId}`,
  };
}

// ---------- estimates ----------

/** USD per million tokens. Users configure prices for agents that report tokens only; nothing is assumed. */
export interface Price { input: number; output: number; cachedInput?: number; }
export type PriceTable = Record<string, Price>;

/** Longest matching key wins, so "gpt-5.5" can override "gpt-5". Matching is case-insensitive prefix. */
export function priceFor(model: string | undefined, table: PriceTable): Price | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  const key = Object.keys(table).filter(k => m.startsWith(k.toLowerCase())).sort((a, b) => b.length - a.length)[0];
  return key ? table[key] : undefined;
}

export function estimateCost(model: string | undefined, t: Tokens, table: PriceTable): number | undefined {
  const p = priceFor(model, table);
  if (!p) return undefined;
  const cached = p.cachedInput ?? p.input;
  return (t.input * p.input + t.cacheRead * cached + t.cacheWrite * p.input + t.output * p.output) / 1e6;
}

// ---------- budgets ----------

export function taskSpend(task: Task): { usd: number; estimated: boolean; unknownRuns: number } {
  let usd = 0, estimated = false, unknownRuns = 0;
  for (const r of task.runs) {
    if (typeof r.costUsd === 'number') { usd += r.costUsd; if (r.costSource === 'estimate') estimated = true; }
    else if (r.tokens && (r.tokens.input || r.tokens.output)) unknownRuns++;
  }
  return { usd, estimated, unknownRuns };
}

/** Remaining USD budget for the task across all its runs, or undefined when it has no budget. */
export function remainingBudget(task: Task): number | undefined {
  const max = task.budget?.maxUsd;
  return typeof max === 'number' ? Math.max(0, max - taskSpend(task).usd) : undefined;
}

// ---------- totals for the status bar ----------

export interface SpendSummary { today: number; week: number; estimated: boolean; running: number; }

/** Spend by run start time: today (local midnight) and the last 7 days. */
export function spendSummary(tasks: Task[], now = new Date()): SpendSummary {
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  const weekAgo = now.getTime() - 7 * 86_400_000;
  const s: SpendSummary = { today: 0, week: 0, estimated: false, running: 0 };
  for (const t of tasks) for (const r of t.runs) {
    if (r.outcome === 'running' && !r.endedAt) s.running++;
    if (typeof r.costUsd !== 'number') continue;
    const at = Date.parse(r.startedAt);
    if (at >= weekAgo) s.week += r.costUsd;
    if (at >= midnight.getTime()) s.today += r.costUsd;
    if (r.costSource === 'estimate' && at >= weekAgo) s.estimated = true;
  }
  return s;
}

/** Claude's own rate-limit report (stream-json `rate_limit_event`): utilization of each window. */
export interface Quota { at: string; windows: { name: string; utilization: number; resetsAt?: number; status?: string }[]; }

export function parseRateLimit(ev: any): Quota | undefined {
  const w = ev?.rate_limit_info?.unifiedWindows;
  if (!w || typeof w !== 'object') return undefined;
  const windows = Object.entries(w)
    .filter(([, v]: any) => typeof v?.utilization === 'number')
    .map(([name, v]: any) => ({ name, utilization: v.utilization, resetsAt: v.resetsAt, status: v.status }));
  return windows.length ? { at: new Date().toISOString(), windows } : undefined;
}

export const fmtUsd = (n: number) => n >= 100 ? `$${n.toFixed(0)}` : n >= 0.995 ? `$${n.toFixed(2)}` : `$${n.toFixed(n === 0 ? 2 : 3).replace(/0$/, '')}`;
export function costLabel(usd: number | undefined, source?: CostSource): string {
  if (typeof usd !== 'number') return '—';
  return `${source === 'estimate' ? '~' : ''}${fmtUsd(usd)}`;
}
