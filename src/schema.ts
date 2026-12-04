// Task schema v2 (PRD R1). Pure module: no `vscode` import, unit-tested.

export const SCHEMA_VERSION = 2;

export type Status =
  | 'backlog' | 'ready' | 'running' | 'needs_input' | 'review' | 'done' | 'failed' | 'cancelled';
export type Priority = 'high' | 'medium' | 'low';
export type Provider = 'linear' | 'asana' | 'notion';
export type AgentId = 'claude' | 'codex' | 'acp' | 'manual';

export const STATUSES: Status[] = ['backlog', 'ready', 'running', 'needs_input', 'review', 'done', 'failed', 'cancelled'];
export const STATUS_LABEL: Record<Status, string> = {
  backlog: 'Backlog', ready: 'Ready', running: 'Running', needs_input: 'Needs input',
  review: 'Review', done: 'Done', failed: 'Failed', cancelled: 'Cancelled',
};
export const STATUS_ICON: Record<Status, string> = {
  backlog: 'circle-large-outline', ready: 'circle-outline', running: 'sync~spin', needs_input: 'bell-dot',
  review: 'eye', done: 'pass-filled', failed: 'error', cancelled: 'circle-slash',
};
/** Statuses that count as finished for dependency purposes. */
export const TERMINAL: Status[] = ['done', 'cancelled'];
/** Statuses where an agent is (or may be) working. */
export const ACTIVE: Status[] = ['running', 'needs_input'];
/** Statuses an agent may set through MCP. Done is reserved for humans/evidence (PRD principle 2). */
export const AGENT_SETTABLE: Status[] = ['running', 'needs_input', 'review', 'failed'];

/** Board columns group several statuses. */
export const COLUMNS: { id: string; label: string; statuses: Status[]; dropStatus: Status }[] = [
  { id: 'backlog', label: 'Backlog', statuses: ['backlog'], dropStatus: 'backlog' },
  { id: 'ready', label: 'Ready', statuses: ['ready'], dropStatus: 'ready' },
  { id: 'running', label: 'In progress', statuses: ['running', 'needs_input'], dropStatus: 'running' },
  { id: 'review', label: 'Review', statuses: ['review'], dropStatus: 'review' },
  { id: 'done', label: 'Done', statuses: ['done', 'failed', 'cancelled'], dropStatus: 'done' },
];
export const PRIORITY_RANK: Record<Priority, number> = { high: 0, medium: 1, low: 2 };
/** "Move to next" for quick human status changes. */
export const NEXT_STATUS: Record<Status, Status> = {
  backlog: 'ready', ready: 'running', running: 'review', needs_input: 'running',
  review: 'done', done: 'ready', failed: 'ready', cancelled: 'ready',
};
export function columnOf(status: Status) {
  return COLUMNS.find(c => c.statuses.includes(status))!;
}

export type TaskSource =
  | { type: 'manual' }
  | { type: 'plan'; goal: string }
  | { type: 'todo'; file: string; line: number }
  | { type: 'github'; number: number; url: string }
  | { type: 'external'; provider: Provider; id: string; url?: string }
  | { type: 'subtask'; parentId: string }
  /** Imported from a spec tool's task file (PRD R3); `ref` is the tool's own id (e.g. "1.2", "T004"). */
  | { type: 'spec'; format: SpecFormat; file: string; ref: string; line?: number };

export type SpecFormat = 'kiro' | 'speckit' | 'taskmaster';

/** A tracker issue a task is linked to (imported from it, or created for it as a sub-issue). */
export interface TrackerRef { tracker: 'github' | 'linear'; id: string; number?: number; url?: string; repo?: string; }

/** Two-way sync bookkeeping (PRD R21): snapshots from the last sync tell who changed what since. */
export interface SyncState {
  /** Set when the issue was created from this task (sub-issues); imported tasks are linked via `source`. */
  link?: TrackerRef;
  remote?: { title: string; state: string; assignee?: string; updatedAt?: string };
  local?: { title: string; owner?: string };
  pushedStatus?: Status;
  prLinked?: string;
  /** Keys of reports already posted (e.g. "review:<verification time>", "done"). */
  reported?: string[];
  conflicts?: SyncConflict[];
  lastSyncAt?: string;
}
export interface SyncConflict { field: 'title' | 'owner' | 'state'; local?: string; remote?: string; note: string; at: string; }

export interface AcceptanceCriterion {
  id: string;
  text: string;
  verifiedBy: 'check' | 'reviewer' | 'agent-evidence';
  status: 'pending' | 'met' | 'unmet';
  evidence?: string;
  /** A human confirmed this criterion in the review view (required when verifiedBy is "reviewer"). */
  confirmed?: boolean;
}

export interface Spec {
  goal?: string;
  acceptanceCriteria: AcceptanceCriterion[];
  design?: string;
}

export type MemoryKind = 'decision' | 'constraint' | 'failed-approach' | 'note';
export interface MemoryEntry { at: string; author: string; kind: MemoryKind; text: string; }
export interface LogEntry { at: string; text: string; }

export interface Task {
  id: string;
  title: string;
  description?: string;
  status: Status;
  priority: Priority;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  spec: Spec;
  dependsOn: string[];
  /** Human accountable for the task (PRD R1, Linear delegate model). */
  owner?: string;
  /** Agent that executes the task. */
  executor?: { agent: AgentId; model?: string };
  /** Commands that must pass before Done (enforced in M2). */
  checks: string[];
  /** Globs the agent may not modify (enforced in M2). */
  protectedPaths: string[];
  budget?: { maxUsd?: number; maxTurns?: number };
  source: TaskSource;
  branch?: string;
  worktree?: string;
  prUrl?: string;
  memory: MemoryEntry[];
  log: LogEntry[];
  runs: RunRecord[];
  verification?: Verification;
  doneOverride?: DoneOverride;
  env?: TaskEnv;
  sync?: SyncState;
}

/** One agent attempt at a task (PRD R12). Event detail lives in .agentic-pm/runs/<task>/<run>.events.jsonl. */
export type RunOutcome = 'running' | 'needs_input' | 'review' | 'failed' | 'ended';
export interface RunRecord {
  id: string;
  agent: AgentId;
  model?: string;
  cwd: string;
  branch?: string;
  /** HEAD when the run started; the diff for review and the protected-path check are taken against it. */
  baseCommit?: string;
  startedAt: string;
  endedAt?: string;
  outcome: RunOutcome;
  exitReason?: string;
  sessionId?: string;
  transcriptPath?: string;
  costUsd?: number;
  /** reported = the agent's own total (Claude result), otel = Claude telemetry, estimate = tokens × configured price. */
  costSource?: CostSource;
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  turns?: number;
  /** terminal = interactive CLI in a VS Code terminal; headless = structured events parsed by the extension. */
  mode?: 'terminal' | 'headless';
}

export type CostSource = 'reported' | 'otel' | 'estimate';

/** Per-task runtime environment (PRD R5): a port block and names unique to the task, so parallel runs don't collide. */
export interface TaskEnv {
  slot: number;
  portBase: number;
  portCount: number;
  composeProject: string;
  dbName: string;
  /** Directory the env file was written to and setup ran in. */
  cwd?: string;
  setupAt?: string;
}

export interface CheckResult {
  command: string;
  exitCode: number | null;
  passed: boolean;
  durationMs: number;
  timedOut?: boolean;
}

/** Result of running checks + the protected-path diff check (PRD R10). Full output is in runs/<task>/verification.json. */
export interface Verification {
  at: string;
  by: string;
  cwd: string;
  baseCommit?: string;
  /** Tree hash of the working state that was verified; Done requires it to still match. */
  fingerprint: string;
  /** Hash of checks + protectedPaths at verification time; editing either invalidates it. */
  configHash: string;
  checks: CheckResult[];
  changedFiles: string[];
  protectedViolations: string[];
}

export interface DoneOverride { at: string; by: string; reason: string; }

export interface LedgerFile { version: number; tasks: Task[]; }

export const MEMORY_KINDS: MemoryKind[] = ['decision', 'constraint', 'failed-approach', 'note'];

export function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

const V1_STATUS: Record<string, Status> = { todo: 'ready', doing: 'running', done: 'done' };

function str(x: unknown): string | undefined {
  return typeof x === 'string' && x.trim() ? x : undefined;
}
function strArr(x: unknown): string[] {
  return Array.isArray(x) ? x.filter(v => typeof v === 'string' && v.trim()).map(String) : [];
}

export function normalizeCriterion(raw: any, i: number): AcceptanceCriterion | undefined {
  const text = typeof raw === 'string' ? raw : str(raw?.text);
  if (!text) return undefined;
  return {
    id: str(raw?.id) ?? `ac${i + 1}`,
    text: text.trim(),
    verifiedBy: ['check', 'reviewer', 'agent-evidence'].includes(raw?.verifiedBy) ? raw.verifiedBy : 'reviewer',
    status: ['pending', 'met', 'unmet'].includes(raw?.status) ? raw.status : 'pending',
    evidence: str(raw?.evidence),
    confirmed: raw?.confirmed === true ? true : undefined,
  };
}

/** Accepts v1 tasks, v2 tasks, and partial tasks written by hand or by an agent. */
export function normalizeTask(raw: any): Task {
  const now = new Date().toISOString();
  const status: Status = STATUSES.includes(raw?.status) ? raw.status : (V1_STATUS[raw?.status] ?? 'ready');
  const priority: Priority = ['high', 'medium', 'low'].includes(raw?.priority) ? raw.priority : 'medium';
  const crit = Array.isArray(raw?.spec?.acceptanceCriteria) ? raw.spec.acceptanceCriteria : [];
  const memory: MemoryEntry[] = (Array.isArray(raw?.memory) ? raw.memory : [])
    .filter((m: any) => str(m?.text))
    .map((m: any) => ({
      at: str(m.at) ?? now, author: str(m.author) ?? 'unknown',
      kind: MEMORY_KINDS.includes(m.kind) ? m.kind : 'note', text: String(m.text),
    }));
  return {
    id: str(raw?.id) ?? newId(),
    title: str(raw?.title) ?? 'Untitled',
    description: str(raw?.description),
    status,
    priority,
    labels: strArr(raw?.labels),
    createdAt: str(raw?.createdAt) ?? now,
    updatedAt: str(raw?.updatedAt) ?? str(raw?.createdAt) ?? now,
    spec: {
      goal: str(raw?.spec?.goal),
      acceptanceCriteria: crit.map(normalizeCriterion).filter(Boolean) as AcceptanceCriterion[],
      design: str(raw?.spec?.design),
    },
    dependsOn: strArr(raw?.dependsOn),
    owner: str(raw?.owner),
    executor: raw?.executor && ['claude', 'codex', 'acp', 'manual'].includes(raw.executor.agent)
      ? { agent: raw.executor.agent, model: str(raw.executor.model) } : undefined,
    checks: strArr(raw?.checks),
    protectedPaths: strArr(raw?.protectedPaths),
    budget: raw?.budget && (typeof raw.budget.maxUsd === 'number' || typeof raw.budget.maxTurns === 'number')
      ? { maxUsd: raw.budget.maxUsd, maxTurns: raw.budget.maxTurns } : undefined,
    source: raw?.source?.type ? raw.source : { type: 'manual' },
    branch: str(raw?.branch),
    worktree: str(raw?.worktree),
    prUrl: str(raw?.prUrl),
    memory,
    log: Array.isArray(raw?.log) ? raw.log.filter((l: any) => str(l?.text)) : [],
    runs: Array.isArray(raw?.runs) ? raw.runs.filter((r: any) => str(r?.id) && str(r?.startedAt)) : [],
    verification: raw?.verification && str(raw.verification.fingerprint) && Array.isArray(raw.verification.checks)
      ? raw.verification : undefined,
    doneOverride: raw?.doneOverride && str(raw.doneOverride.reason) ? raw.doneOverride : undefined,
    sync: raw?.sync && typeof raw.sync === 'object' ? raw.sync : undefined,
    env: raw?.env && Number.isInteger(raw.env.slot) && Number.isInteger(raw.env.portBase) && str(raw.env.composeProject) ? raw.env : undefined,
  };
}

/** v1 = bare array of tasks; v2 = { version: 2, tasks }. Drops dangling dependency ids. */
export function migrate(raw: unknown): { file: LedgerFile; migratedFrom?: number } {
  let tasksRaw: unknown[] = [];
  let from: number | undefined;
  if (Array.isArray(raw)) { tasksRaw = raw; from = 1; }
  else if (raw && typeof raw === 'object' && Array.isArray((raw as any).tasks)) {
    tasksRaw = (raw as any).tasks;
    const v = Number((raw as any).version);
    if (v !== SCHEMA_VERSION) from = Number.isFinite(v) ? v : 1;
  }
  const tasks = tasksRaw.map(normalizeTask);
  const ids = new Set(tasks.map(t => t.id));
  for (const t of tasks) t.dependsOn = [...new Set(t.dependsOn)].filter(d => d !== t.id && ids.has(d));
  return { file: { version: SCHEMA_VERSION, tasks }, migratedFrom: from };
}

/** Stable, diff-friendly serialization. */
export function serialize(file: LedgerFile): string {
  return JSON.stringify({ version: SCHEMA_VERSION, tasks: file.tasks }, null, 2) + '\n';
}
