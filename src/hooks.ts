// Claude Code hooks → live task status, run records and protected-path enforcement (PRD R10, R12, R16).
// Pure Node: the hook commands POST their JSON payload to the extension's local server, which calls
// `handleHook`. Tested with real curl commands and with a real Claude Code run.
import * as fs from 'fs';
import * as path from 'path';
import { Ledger } from './ledger';
import { Task, Status, RunOutcome, RunRecord, ACTIVE } from './schema';
import { BOOKKEEPING_DIR, matchesGlob } from './evidence';

/** Tools whose target file is checked against protectedPaths before they run. */
export const EDIT_TOOLS = 'Edit|Write|MultiEdit|NotebookEdit';

export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Hook command: POST stdin to the extension, print its JSON answer. The bearer token is read from a 0600
 * file (`-H @file`) so it never appears in the process list. If VS Code is closed the hook is a no-op.
 */
export function hookCommand(hookUrl: string, headersFile: string, taskId: string, runId: string): string {
  const url = `${hookUrl}?task=${encodeURIComponent(taskId)}&run=${encodeURIComponent(runId)}`;
  return `curl -sS --max-time 5 -X POST -H @${shq(headersFile)} -H 'Content-Type: application/json' --data-binary @- ${shq(url)} 2>/dev/null || echo '{}'`;
}

/** The `hooks` block of the per-run Claude settings file. */
export function hookSettings(opts: { hookUrl: string; headersFile: string; contextFile: string; taskId: string; runId: string }) {
  const post = { type: 'command', command: hookCommand(opts.hookUrl, opts.headersFile, opts.taskId, opts.runId), timeout: 10 };
  const all = [{ hooks: [post] }];
  return {
    // Task context at startup, resume and after compaction. `cat` works even if VS Code is closed.
    SessionStart: [{ hooks: [{ type: 'command', command: `cat ${shq(opts.contextFile)}` }] }],
    PreToolUse: [{ matcher: EDIT_TOOLS, hooks: [post] }],
    PostToolUse: all,
    UserPromptSubmit: all,
    Notification: all,
    PermissionRequest: all,
    Stop: all,
    SessionEnd: all,
  };
}

// ---------- protected paths ----------

function targetPaths(input: any): string[] {
  if (!input || typeof input !== 'object') return [];
  return [input.file_path, input.notebook_path, input.path].filter((p): p is string => typeof p === 'string' && !!p);
}

const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Resolves symlinks in the longest existing prefix of `p` (the file itself may not exist yet). Agents report
 * real paths (macOS: /private/var/… for /var/…), so both sides must be compared in the same form.
 */
export function realish(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(head), ...tail.reverse()); } catch { /* not there yet */ }
    const up = path.dirname(head);
    if (up === head) return path.resolve(p);
    tail.push(path.basename(head));
    head = up;
  }
}

/** Why this tool call must be refused, or undefined to allow it. */
export function protectedReason(task: Task, cwdIn: string, rootIn: string, toolInput: any): string | undefined {
  const cwd = realish(cwdIn), root = realish(rootIn);
  for (const raw of targetPaths(toolInput)) {
    const abs = realish(path.resolve(cwdIn, raw));
    for (const base of [cwd, root]) {
      if (inside(abs, path.join(base, BOOKKEEPING_DIR))) {
        return `${raw} is Agentic PM bookkeeping. Do not edit it; use the agentic-pm MCP tools (get_task, report_progress, add_memory, request_review).`;
      }
    }
    const base = inside(abs, cwd) ? cwd : inside(abs, root) ? root : undefined;
    if (!base) continue;
    const rel = path.relative(base, abs).replace(/\\/g, '/');
    const glob = task.protectedPaths.find(g => matchesGlob(rel, g));
    if (glob) {
      return `${rel} is protected for task ${task.id} (matches "${glob}"). Do not modify it; change the code instead. ` +
        'If you believe it really must change, call update_status with "needs_input" and explain why.';
    }
  }
  return undefined;
}

// ---------- transcript usage ----------

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; }

/** Token totals from a Claude Code transcript (JSONL). Streaming writes a message several times: count each id once. */
export function transcriptUsage(jsonl: string): Usage {
  const byMsg = new Map<string, any>();
  let anon = 0;
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    const u = e?.message?.usage;
    if (e?.type !== 'assistant' || !u) continue;
    byMsg.set(e.message.id ?? `anon-${anon++}`, u);
  }
  const sum: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const u of byMsg.values()) {
    sum.input += u.input_tokens ?? 0;
    sum.output += u.output_tokens ?? 0;
    sum.cacheRead += u.cache_read_input_tokens ?? 0;
    sum.cacheWrite += u.cache_creation_input_tokens ?? 0;
  }
  return sum;
}

// ---------- the handler ----------

export interface HookContext {
  ledger: Ledger;
  /** Workspace root (where .agentic-pm lives). */
  root: string;
  agentName?: string;
}

const NEEDS_INPUT_NOTIFICATIONS = new Set(['permission_prompt', 'idle_prompt', 'elicitation_dialog']);

function outcomeOf(status: Status): RunOutcome {
  return status === 'running' || status === 'needs_input' || status === 'review' || status === 'failed' ? status : 'ended';
}

export function eventsFile(root: string, taskId: string, runId: string): string {
  return path.join(root, BOOKKEEPING_DIR, 'runs', taskId, `${runId}.events.jsonl`);
}

function logEvent(root: string, taskId: string, runId: string, entry: object) {
  try {
    const f = eventsFile(root, taskId, runId);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* event log is best effort */ }
}

/**
 * Handles one hook event for a task's run and returns the JSON the hook prints. Status rules:
 * - Notification (permission/idle/elicitation) or PermissionRequest while running → needs_input
 * - the agent continuing (PreToolUse, PostToolUse, UserPromptSubmit) while needs_input → running
 * - Stop while still running (no request_review) → needs_input: the agent ended its turn and is waiting
 * - SessionEnd while running/needs_input → failed (the session ended before asking for review)
 * Only the task's latest run drives status, so an old resumed session cannot move a newer attempt.
 */
export async function handleHook(ctx: HookContext, q: { task: string; run: string }, payload: any): Promise<object> {
  const { ledger, root } = ctx;
  const by = ctx.agentName ?? 'claude';
  const task = ledger.get(q.task);
  if (!task || !payload || typeof payload !== 'object') return {};
  const run = task.runs.find(r => r.id === q.run);
  const event = String(payload.hook_event_name ?? '');
  const current = !!run && task.runs[task.runs.length - 1]?.id === run.id;

  // Record session identity as soon as any event reveals it.
  if (run) {
    const patch: Partial<RunRecord> = {};
    if (typeof payload.session_id === 'string' && payload.session_id !== run.sessionId) patch.sessionId = payload.session_id;
    if (typeof payload.transcript_path === 'string' && payload.transcript_path !== run.transcriptPath) patch.transcriptPath = payload.transcript_path;
    if (Object.keys(patch).length) await ledger.updateRun(task.id, run.id, patch);
  }

  const move = async (to: Status, note?: string) => {
    if (!current) return;
    const t = ledger.get(task.id)!;
    if (t.status !== to) await ledger.setStatus(t.id, to, by, note);
    await ledger.updateRun(t.id, run!.id, { outcome: outcomeOf(to) });
  };
  const resume = async () => { if (ledger.get(task.id)?.status === 'needs_input') await move('running', 'Agent resumed'); };

  switch (event) {
    case 'PreToolUse': {
      const reason = protectedReason(task, run?.cwd ?? payload.cwd ?? root, root, payload.tool_input);
      if (reason) {
        logEvent(root, task.id, q.run, { event, tool: payload.tool_name, blocked: true, reason, input: targetPaths(payload.tool_input) });
        await ledger.addLog(task.id, `Blocked ${payload.tool_name} on a protected path: ${targetPaths(payload.tool_input).join(', ')}`);
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
      }
      await resume();
      return {};
    }
    case 'PostToolUse':
      logEvent(root, task.id, q.run, { event, tool: payload.tool_name });
      await resume();
      return {};
    case 'UserPromptSubmit':
      logEvent(root, task.id, q.run, { event });
      await resume();
      return {};
    case 'Notification': {
      const type = payload.notification_type;
      logEvent(root, task.id, q.run, { event, type, message: payload.message });
      if ((type === undefined || NEEDS_INPUT_NOTIFICATIONS.has(type)) && ledger.get(task.id)?.status === 'running') {
        await move('needs_input', String(payload.message ?? 'Agent is waiting for you'));
      }
      return {};
    }
    case 'PermissionRequest':
      logEvent(root, task.id, q.run, { event, tool: payload.tool_name });
      if (ledger.get(task.id)?.status === 'running') await move('needs_input', `Permission requested for ${payload.tool_name ?? 'a tool'}`);
      return {};
    case 'Stop':
      logEvent(root, task.id, q.run, { event });
      if (ledger.get(task.id)?.status === 'running') await move('needs_input', 'Agent ended its turn without requesting review');
      return {};
    case 'SessionEnd': {
      logEvent(root, task.id, q.run, { event, reason: payload.reason });
      if (!run) return {};
      let tokens: Usage | undefined;
      const tp = payload.transcript_path ?? run.transcriptPath;
      try { if (tp && fs.existsSync(tp)) tokens = transcriptUsage(fs.readFileSync(tp, 'utf8')); } catch { /* unreadable transcript */ }
      const status = ledger.get(task.id)!.status;
      // A stop by the user or at the budget is handled by the runner, not reported as a failure.
      const ended = run.exitReason === 'stopped' || run.exitReason === 'budget' ? run.exitReason : undefined;
      if (current && ACTIVE.includes(status) && !ended) {
        await move('failed', `Agent session ended (${payload.reason ?? 'unknown'}) before requesting review`);
      }
      await ledger.updateRun(task.id, run.id, {
        endedAt: new Date().toISOString(),
        exitReason: ended ?? (typeof payload.reason === 'string' ? payload.reason : undefined),
        outcome: current ? outcomeOf(ledger.get(task.id)!.status) : 'ended',
        ...(tokens ? { tokens } : {}),
      });
      return {};
    }
    default:
      return {};
  }
}
