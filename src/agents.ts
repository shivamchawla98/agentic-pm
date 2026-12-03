// Agent adapter layer (PRD R4) and the normalized event model (PRD §8). Pure Node, unit-tested.
// Every agent's output is mapped into AgentEvent; status, cost and notifications depend only on these.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentId } from './schema';
import { Tokens, Quota, parseRateLimit } from './cost';

/** Name the board's MCP server is registered under in every agent. */
export const MCP_NAME = 'agentic-pm';

export type AgentEvent =
  | { kind: 'session'; sessionId: string; model?: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; detail?: string }
  | { kind: 'tool_result'; name?: string; ok: boolean; detail?: string }
  /** Incremental usage (Codex reports per turn). */
  | { kind: 'usage'; tokens: Partial<Tokens> }
  /** The agent's own running session cost (ACP usage_update.cost). */
  | { kind: 'cost'; costUsd: number }
  | { kind: 'quota'; quota: Quota }
  | { kind: 'needs_input'; reason: string }
  | { kind: 'error'; text: string; fatal?: boolean }
  /** Session totals when the agent reports them (Claude result). */
  | { kind: 'end'; ok: boolean; reason: string; costUsd?: number; tokens?: Tokens; turns?: number };

export interface AdapterInfo {
  id: Exclude<AgentId, 'manual'>;
  label: string;
  /** Lifecycle hooks report status and block protected edits live (Claude only). */
  hooks: boolean;
  /** Can run interactively in a terminal. */
  terminal: boolean;
  resume: boolean;
  /** native = the agent stops itself at the budget; monitor = the extension stops it. */
  budget: 'native' | 'monitor';
}

export const ADAPTERS: Record<AdapterInfo['id'], AdapterInfo> = {
  claude: { id: 'claude', label: 'Claude Code', hooks: true, terminal: true, resume: true, budget: 'native' },
  codex: { id: 'codex', label: 'Codex', hooks: false, terminal: true, resume: true, budget: 'monitor' },
  acp: { id: 'acp', label: 'ACP agent', hooks: false, terminal: false, resume: false, budget: 'monitor' },
};

/** Finds an executable: configured path, then PATH plus the usual install dirs. */
export function findBin(name: string, configured?: string, extraDirs: string[] = []): string | undefined {
  if (configured) return fs.existsSync(configured) ? configured : undefined;
  const dirs = [...extraDirs, path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH ?? '').split(path.delimiter)];
  for (const d of dirs) {
    const f = path.join(d, name);
    try { if (d && fs.statSync(f).isFile()) return f; } catch { /* not here */ }
  }
  return undefined;
}

const short = (s: unknown, n = 120) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

function toolDetail(input: any): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  return short(input.file_path ?? input.notebook_path ?? input.command ?? input.pattern ?? input.path ?? input.url ?? input.description ?? '') || undefined;
}

// ---------- Claude Code (stream-json) ----------

export interface ClaudeArgs {
  model: string;
  mcpConfigFile: string;
  settingsFile: string;
  prompt: string;
  resume?: string;
  headless?: boolean;
  maxBudgetUsd?: number;
  maxTurns?: number;
  permissionMode?: string;
  allowedTools?: string[];
}

/** argv for `claude`. Headless = `-p` with stream-json events; budget/turn limits only apply there (CLI limitation). */
export function claudeArgs(a: ClaudeArgs): string[] {
  const args = ['--model', a.model];
  if (a.resume) args.push('--resume', a.resume);
  args.push('--mcp-config', a.mcpConfigFile, '--settings', a.settingsFile);
  args.push('--allowedTools', `mcp__${MCP_NAME}`, ...(a.allowedTools ?? []));
  if (a.headless) {
    args.push('--output-format', 'stream-json', '--verbose');
    if (a.permissionMode) args.push('--permission-mode', a.permissionMode);
    if (typeof a.maxBudgetUsd === 'number') args.push('--max-budget-usd', String(Math.max(0.01, +a.maxBudgetUsd.toFixed(2))));
    if (typeof a.maxTurns === 'number') args.push('--max-turns', String(a.maxTurns));
    args.push('-p', '--', a.prompt);
  } else {
    // "--" ends the options: --allowedTools takes several values and would otherwise swallow the prompt.
    args.push('--', a.prompt);
  }
  return args;
}

const claudeTokens = (u: any): Tokens => ({
  input: u?.input_tokens ?? 0, output: u?.output_tokens ?? 0,
  cacheRead: u?.cache_read_input_tokens ?? 0, cacheWrite: u?.cache_creation_input_tokens ?? 0,
});

export function parseClaudeLine(line: string): AgentEvent[] {
  let ev: any;
  try { ev = JSON.parse(line); } catch { return line.trim() ? [{ kind: 'text', text: line }] : []; }
  switch (ev?.type) {
    case 'system':
      return ev.subtype === 'init' && ev.session_id ? [{ kind: 'session', sessionId: ev.session_id, model: ev.model }] : [];
    case 'assistant': {
      const out: AgentEvent[] = [];
      for (const c of ev.message?.content ?? []) {
        if (c?.type === 'text' && c.text?.trim()) out.push({ kind: 'text', text: c.text });
        else if (c?.type === 'tool_use') out.push({ kind: 'tool', name: String(c.name), detail: toolDetail(c.input) });
      }
      return out;
    }
    case 'user': {
      const out: AgentEvent[] = [];
      for (const c of Array.isArray(ev.message?.content) ? ev.message.content : []) {
        if (c?.type === 'tool_result' && c.is_error) out.push({ kind: 'tool_result', ok: false, detail: short(typeof c.content === 'string' ? c.content : JSON.stringify(c.content)) });
      }
      return out;
    }
    case 'rate_limit_event': {
      const q = parseRateLimit(ev);
      return q ? [{ kind: 'quota', quota: q }] : [];
    }
    case 'result':
      return [{
        kind: 'end', ok: ev.subtype === 'success' && !ev.is_error, reason: String(ev.subtype ?? 'result'),
        costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
        tokens: ev.usage ? claudeTokens(ev.usage) : undefined,
        turns: typeof ev.num_turns === 'number' ? ev.num_turns : undefined,
      }];
    default:
      return [];
  }
}

// ---------- Codex (exec --json) ----------

export const CODEX_TOKEN_ENV = 'APM_MCP_TOKEN';

export interface CodexArgs {
  model?: string;
  cwd: string;
  mcpUrl: string;
  prompt: string;
  resume?: string;
  headless?: boolean;
  /** Extra writable dirs, e.g. the main repo's .git so an agent in a worktree can commit. */
  addDirs?: string[];
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
}

/**
 * argv for `codex`. The board's MCP server is added with -c overrides (nothing written to ~/.codex); its token
 * comes from an env var whose name Codex's default shell policy hides from the agent's commands.
 */
export function codexArgs(a: CodexArgs): string[] {
  const common = [
    '-C', a.cwd, '-s', a.sandbox ?? 'workspace-write',
    ...(a.model ? ['-m', a.model] : []),
    '-c', `mcp_servers.${MCP_NAME}.url=${JSON.stringify(a.mcpUrl)}`,
    '-c', `mcp_servers.${MCP_NAME}.bearer_token_env_var=${JSON.stringify(CODEX_TOKEN_ENV)}`,
    // The board's own tools: without this, Codex refuses MCP calls in exec mode (no one to approve them).
    '-c', `mcp_servers.${MCP_NAME}.default_tools_approval_mode="approve"`,
    // Per-task servers (PRD R5) must be able to listen on their ports inside the workspace sandbox.
    ...((a.sandbox ?? 'workspace-write') === 'workspace-write' ? ['-c', 'sandbox_workspace_write.network_access=true'] : []),
    ...(a.addDirs ?? []).flatMap(d => ['--add-dir', d]),
  ];
  if (a.headless) {
    return a.resume
      ? ['exec', '--json', ...common, 'resume', a.resume, a.prompt]
      : ['exec', '--json', ...common, a.prompt];
  }
  return a.resume ? ['resume', ...common, a.resume, a.prompt] : [...common, '-a', 'on-request', a.prompt];
}

export function parseCodexLine(line: string): AgentEvent[] {
  let ev: any;
  try { ev = JSON.parse(line); } catch { return line.trim() ? [{ kind: 'text', text: line }] : []; }
  const item = ev?.item;
  switch (ev?.type) {
    case 'thread.started':
      return ev.thread_id ? [{ kind: 'session', sessionId: String(ev.thread_id) }] : [];
    case 'item.started':
      if (item?.type === 'command_execution') return [{ kind: 'tool', name: 'shell', detail: short(item.command) }];
      if (item?.type === 'mcp_tool_call') return [{ kind: 'tool', name: `${item.server}.${item.tool}` }];
      return [];
    case 'item.completed':
      switch (item?.type) {
        case 'agent_message': return item.text?.trim() ? [{ kind: 'text', text: item.text }] : [];
        case 'command_execution':
          return typeof item.exit_code === 'number' && item.exit_code !== 0
            ? [{ kind: 'tool_result', name: 'shell', ok: false, detail: `exit ${item.exit_code}: ${short(item.command)}` }] : [];
        case 'file_change':
          return [{ kind: 'tool', name: 'edit', detail: short((item.changes ?? []).map((c: any) => `${c.kind ?? ''} ${c.path}`.trim()).join(', ')) }];
        case 'mcp_tool_call':
          return item.status === 'failed' ? [{ kind: 'tool_result', name: `${item.server}.${item.tool}`, ok: false, detail: short(item.error?.message) }] : [];
        case 'web_search': return [{ kind: 'tool', name: 'web_search', detail: short(item.query) }];
        case 'error': return [{ kind: 'error', text: String(item.message ?? 'error') }];
        default: return [];
      }
    case 'turn.completed': {
      const u = ev.usage ?? {};
      const cached = u.cached_input_tokens ?? 0;
      return [{ kind: 'usage', tokens: { input: Math.max(0, (u.input_tokens ?? 0) - cached), cacheRead: cached, output: u.output_tokens ?? 0 } }];
    }
    case 'turn.failed':
      return [{ kind: 'error', text: String(ev.error?.message ?? 'turn failed'), fatal: true }];
    case 'error':
      return [{ kind: 'error', text: String(ev.message ?? 'error') }];
    default:
      return [];
  }
}

/** One-line rendering of an event for the run's output terminal. */
export function describeEvent(e: AgentEvent): string | undefined {
  switch (e.kind) {
    case 'session': return `● session ${e.sessionId}${e.model ? ` (${e.model})` : ''}`;
    case 'text': return e.text.trim();
    case 'tool': return `→ ${e.name}${e.detail ? ` ${e.detail}` : ''}`;
    case 'tool_result': return `  ✖ ${e.name ? e.name + ' ' : ''}failed${e.detail ? `: ${e.detail}` : ''}`;
    case 'needs_input': return `⏸ ${e.reason}`;
    case 'error': return `${e.fatal ? '✖' : '!'} ${e.text}`;
    case 'end': return `■ ${e.ok ? 'finished' : 'stopped'} (${e.reason})${typeof e.costUsd === 'number' ? ` · $${e.costUsd.toFixed(3)}` : ''}${e.turns ? ` · ${e.turns} turns` : ''}`;
    default: return undefined;
  }
}
