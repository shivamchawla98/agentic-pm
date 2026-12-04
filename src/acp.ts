// Generic Agent Client Protocol adapter (PRD R4). Pure Node, unit-tested against a fake agent and run
// end-to-end against a real one. ACP is JSON-RPC 2.0 over the agent's stdio, one message per line:
// initialize → session/new (with the board's MCP server) → session/prompt, while the agent streams
// session/update notifications and may ask session/request_permission.
import { ChildProcess, spawn } from 'child_process';
import { agentEnv } from './childEnv';
import { AgentEvent, MCP_NAME } from './agents';

export const ACP_PROTOCOL_VERSION = 1;

export interface PermissionRequest {
  title: string;
  kind?: string;
  options: { optionId: string; name: string; kind: string }[];
}
/** Returns the chosen optionId, or undefined to cancel. */
export type PermissionHandler = (req: PermissionRequest) => Promise<string | undefined>;

export interface AcpRunOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  prompt: string;
  mcp?: { url: string; token: string };
  onEvent: (e: AgentEvent) => void;
  onPermission?: PermissionHandler;
  onStderr?: (s: string) => void;
}

export interface AcpRun {
  done: Promise<{ ok: boolean; reason: string; code: number | null }>;
  stop(): void;
  child: ChildProcess;
}

/**
 * Policy when nobody answers (no handler): allow once for reads/edits inside the workspace, which the
 * protected-path diff check backstops at Verify; reject anything else (e.g. shell) so a headless run never
 * gets broader rights than the user chose.
 */
export function defaultPermission(req: PermissionRequest): string | undefined {
  const allow = req.options.find(o => o.kind === 'allow_once');
  const reject = req.options.find(o => o.kind === 'reject_once') ?? req.options.find(o => o.kind.startsWith('reject'));
  return ['read', 'edit', 'search', 'think', 'fetch'].includes(req.kind ?? '') ? (allow ?? reject)?.optionId : reject?.optionId;
}

export function startAcp(o: AcpRunOptions): AcpRun {
  const child = spawn(o.command, o.args ?? [], { cwd: o.cwd, env: agentEnv(o.env), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let message = '';
  const flush = () => { if (message.trim()) o.onEvent({ kind: 'text', text: message }); message = ''; };
  const tools = new Map<string, string>();

  const send = (m: object) => { if (child.stdin?.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); };
  const request = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });

  const onUpdate = (u: any) => {
    switch (u?.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text') message += u.content.text;
        break;
      case 'tool_call':
        flush();
        tools.set(u.toolCallId, u.title ?? u.kind ?? 'tool');
        o.onEvent({ kind: 'tool', name: String(u.kind ?? 'tool'), detail: u.title });
        break;
      case 'tool_call_update':
        if (u.status === 'failed') o.onEvent({ kind: 'tool_result', name: tools.get(u.toolCallId), ok: false });
        break;
      case 'usage_update':
        // `used`/`size` describe context-window fill, not spend; only the session cost is usable.
        if (typeof u.cost?.amount === 'number' && (u.cost.currency ?? 'USD') === 'USD') o.onEvent({ kind: 'cost', costUsd: u.cost.amount });
        break;
      default:
        break;
    }
  };

  const onRequest = async (m: any) => {
    if (m.method === 'session/request_permission') {
      flush();
      const req: PermissionRequest = {
        title: String(m.params?.toolCall?.title ?? 'a tool'),
        kind: m.params?.toolCall?.kind,
        options: (m.params?.options ?? []).map((x: any) => ({ optionId: String(x.optionId), name: String(x.name ?? x.optionId), kind: String(x.kind ?? '') })),
      };
      o.onEvent({ kind: 'needs_input', reason: `Permission requested: ${req.title}` });
      let choice: string | undefined;
      try { choice = await (o.onPermission ?? (async r => defaultPermission(r)))(req); } catch { choice = undefined; }
      const picked = req.options.find(x => x.optionId === choice);
      o.onEvent({ kind: 'tool', name: 'permission', detail: `${picked ? picked.name : 'cancelled'} — ${req.title}` });
      send({ id: m.id, result: { outcome: picked ? { outcome: 'selected', optionId: picked.optionId } : { outcome: 'cancelled' } } });
      return;
    }
    // We advertise no fs/terminal capabilities, so agents use their own tools.
    send({ id: m.id, error: { code: -32601, message: `Method not supported by Proofboard: ${m.method}` } });
  };

  let buf = '';
  child.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { o.onStderr?.(line + '\n'); continue; }
      if (m.id !== undefined && m.method === undefined) {
        const p = pending.get(m.id);
        if (!p) continue;
        pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message ?? 'ACP error')) : p.resolve(m.result);
      } else if (m.method === 'session/update') onUpdate(m.params?.update);
      else if (m.method && m.id !== undefined) void onRequest(m);
    }
  });
  child.stderr!.on('data', (d: Buffer) => o.onStderr?.(d.toString()));

  const exited = new Promise<number | null>(resolve => {
    child.on('error', e => { o.onEvent({ kind: 'error', text: e.message, fatal: true }); resolve(127); });
    child.on('close', code => {
      for (const p of pending.values()) p.reject(new Error(`agent exited (${code})`));
      pending.clear();
      resolve(code);
    });
  });

  let stopped = false;
  let sessionId: string | undefined;
  const done = (async () => {
    try {
      const init = await request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agentic-pm', version: '0.4.0' },
      });
      const http = !!init?.agentCapabilities?.mcpCapabilities?.http;
      const mcpServers = o.mcp && http
        ? [{ type: 'http', name: MCP_NAME, url: o.mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${o.mcp.token}` }] }]
        : [];
      if (o.mcp && !http) o.onEvent({ kind: 'error', text: 'This ACP agent does not support HTTP MCP servers; it cannot report to the board (status comes from the run outcome).' });
      const s = await request('session/new', { cwd: o.cwd, mcpServers });
      sessionId = String(s?.sessionId ?? '');
      o.onEvent({ kind: 'session', sessionId });
      const r = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: o.prompt }] });
      flush();
      const reason = String(r?.stopReason ?? 'end_turn');
      const u = r?.usage;
      const tokens = u && typeof u === 'object'
        ? { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cachedReadTokens ?? 0, cacheWrite: u.cachedWriteTokens ?? 0 } : undefined;
      o.onEvent({ kind: 'end', ok: reason === 'end_turn', reason, ...(tokens ? { tokens } : {}) });
      child.stdin?.end();
      killSoon();
      const code = await exited;
      return { ok: reason === 'end_turn', reason, code };
    } catch (e: any) {
      flush();
      const code = await Promise.race([exited, new Promise<null>(r => setTimeout(() => r(null), 2000))]);
      const reason = stopped ? 'stopped' : String(e?.message ?? e);
      o.onEvent({ kind: 'end', ok: false, reason });
      killSoon();
      return { ok: false, reason, code };
    }
  })();

  function killSoon() {
    setTimeout(() => { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* gone */ } }, 1500).unref();
  }

  return {
    child,
    done,
    stop() {
      stopped = true;
      if (sessionId) send({ method: 'session/cancel', params: { sessionId } });
      setTimeout(() => { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* gone */ } }, 1000).unref();
    },
  };
}
