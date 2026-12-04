// The board as an MCP server (PRD R19). Runs inside the extension host over localhost HTTP,
// sharing the extension's Ledger instance so there is exactly one writer of tasks.json.
// Plain Node (no `vscode`), so it is exercised end-to-end in tests with a real agent.
import * as http from 'http';
import { randomBytes, timingSafeEqual } from 'crypto';
import { AddressInfo } from 'net';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Ledger, LedgerError } from './ledger';
import { Task, AGENT_SETTABLE, STATUS_LABEL, MEMORY_KINDS } from './schema';
import { blockers, nextReady } from './graph';
import { renderTaskContext } from './context';

export interface RunningMcp { url: string; token: string; close(): Promise<void>; }

const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] });
const fail = (s: string) => ({ content: [{ type: 'text' as const, text: s }], isError: true });

function summary(t: Task, all: Task[]) {
  const b = blockers(t, all);
  return {
    id: t.id, title: t.title, status: t.status, priority: t.priority, owner: t.owner ?? null,
    blockedBy: b.map(x => x.id), acceptanceCriteria: t.spec.acceptanceCriteria.length,
  };
}

function buildServer(ledger: Ledger, agentName: string): McpServer {
  const server = new McpServer({ name: 'agentic-pm', version: '0.2.0' });
  const guard = async <T>(fn: () => Promise<T>) => {
    try { return await fn(); } catch (e: any) { return fail(e instanceof LedgerError ? e.message : `Error: ${e?.message ?? e}`); }
  };

  server.registerTool('list_tasks', {
    description: 'List tasks on the Proofboard board. Optionally filter by status.',
    inputSchema: { status: z.enum(['backlog', 'ready', 'running', 'needs_input', 'review', 'done', 'failed', 'cancelled']).optional() },
  }, async ({ status }) => {
    const all = ledger.tasks;
    return text(JSON.stringify(all.filter(t => !status || t.status === status).map(t => summary(t, all)), null, 2));
  });

  server.registerTool('get_task', {
    description: 'Get one task with its goal, acceptance criteria, dependencies, memory and reporting rules (as Markdown), plus raw JSON.',
    inputSchema: { id: z.string() },
  }, async ({ id }) => guard(async () => {
    const t = ledger.require(id);
    return text(renderTaskContext(t, ledger.tasks) + '\n---\nRaw JSON:\n' + JSON.stringify(t, null, 2));
  }));

  server.registerTool('next_ready_task', {
    description: 'The highest-priority task that is Ready and has all dependencies finished, or null.',
    inputSchema: {},
  }, async () => {
    const t = nextReady(ledger.tasks);
    return text(t ? JSON.stringify(summary(t, ledger.tasks), null, 2) : 'null');
  });

  server.registerTool('update_status', {
    description: `Set a task's status. Agents may set: ${AGENT_SETTABLE.join(', ')}. Use request_review when finished; only humans mark tasks done.`,
    inputSchema: { id: z.string(), status: z.string(), note: z.string().optional() },
  }, async ({ id, status, note }) => guard(async () => {
    if (!AGENT_SETTABLE.includes(status as any)) {
      return fail(`Agents cannot set status "${status}". Allowed: ${AGENT_SETTABLE.join(', ')}. When finished, call request_review.`);
    }
    const t = ledger.require(id);
    if (status === 'running' && blockers(t, ledger.tasks).length) {
      return fail(`Task is blocked by: ${blockers(t, ledger.tasks).map(b => `${b.id} (${b.title})`).join(', ')}`);
    }
    await ledger.setStatus(id, status as any, agentName, note);
    return text(`Status is now ${STATUS_LABEL[status as keyof typeof STATUS_LABEL]}.`);
  }));

  server.registerTool('report_progress', {
    description: 'Append a short progress note to the task log.',
    inputSchema: { id: z.string(), text: z.string().min(1) },
  }, async ({ id, text: note }) => guard(async () => {
    await ledger.addLog(id, `${agentName}: ${note}`);
    return text('Logged.');
  }));

  server.registerTool('add_memory', {
    description: 'Record durable task memory that future sessions must respect: a decision, a constraint, a failed approach, or a note.',
    inputSchema: { id: z.string(), kind: z.enum(MEMORY_KINDS as [string, ...string[]]), text: z.string().min(1) },
  }, async ({ id, kind, text: t }) => guard(async () => {
    await ledger.addMemory(id, kind as any, t, agentName);
    return text('Memory saved.');
  }));

  server.registerTool('request_review', {
    description: 'Call when the work is finished. Moves the task to Review with your summary and per-criterion evidence. A human then accepts or rejects.',
    inputSchema: {
      id: z.string(),
      summary: z.string().min(1),
      criteria: z.array(z.object({ id: z.string(), met: z.boolean(), evidence: z.string() })).optional(),
    },
  }, async ({ id, summary: s, criteria }) => guard(async () => {
    const t = ledger.require(id);
    for (const c of criteria ?? []) {
      const ac = t.spec.acceptanceCriteria.find(a => a.id === c.id);
      // A new claim from the agent needs a fresh human confirmation.
      if (ac) { ac.status = c.met ? 'met' : 'unmet'; ac.evidence = c.evidence; ac.confirmed = undefined; }
    }
    await ledger.setStatus(id, 'review', agentName, s);
    const unmet = t.spec.acceptanceCriteria.filter(a => a.status !== 'met').map(a => a.id);
    return text(`Task is in Review.${unmet.length ? ` Criteria not reported as met: ${unmet.join(', ')}.` : ''}`);
  }));

  server.registerTool('create_subtask', {
    description: 'Split work: create a subtask. The parent becomes dependent on it (blocked until the subtask is done).',
    inputSchema: {
      parentId: z.string(), title: z.string().min(1), description: z.string().optional(),
      acceptanceCriteria: z.array(z.string()).optional(),
    },
  }, async ({ parentId, title, description, acceptanceCriteria }) => guard(async () => {
    const parent = ledger.require(parentId);
    const sub = await ledger.add({
      title, description, acceptanceCriteria, priority: parent.priority, owner: parent.owner,
      source: { type: 'subtask', parentId },
    });
    await ledger.setDependsOn(parentId, [...parent.dependsOn, sub.id]);
    return text(JSON.stringify(summary(sub, ledger.tasks), null, 2));
  }));

  return server;
}

/** Starts the MCP server on 127.0.0.1 (random port). Every request must carry the bearer token. */
/** Claude Code hook events POSTed to /hook?task=…&run=…; the returned object is the hook's stdout JSON. */
export type HookHandler = (q: { task: string; run: string }, payload: any) => Promise<object>;
/** OTLP/HTTP JSON metrics POSTed by Claude Code to /otel/v1/metrics (PRD R17). */
export type OtelHandler = (body: any) => Promise<void>;

export async function startMcpServer(ledger: Ledger, opts: { port?: number; token?: string; agentName?: string; onHook?: HookHandler; onOtel?: OtelHandler } = {}): Promise<RunningMcp> {
  const token = opts.token ?? randomBytes(24).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);

  const httpServer = http.createServer(async (req, res) => {
    const auth = Buffer.from(String(req.headers.authorization ?? ''));
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(401).end('unauthorized'); return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const otel = url.pathname.startsWith('/otel/') && !!opts.onOtel;
    if (url.pathname !== '/mcp' && !(url.pathname === '/hook' && opts.onHook) && !otel) { res.writeHead(404).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }

    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
    } catch { res.writeHead(400).end('bad json'); return; }

    if (otel) {
      if (url.pathname === '/otel/v1/metrics') { try { await opts.onOtel!(body); } catch { /* telemetry is best effort */ } }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }

    if (url.pathname === '/hook') {
      let out: object = {};
      try {
        out = await opts.onHook!({ task: url.searchParams.get('task') ?? '', run: url.searchParams.get('run') ?? '' }, body);
      } catch { /* a hook must never break the agent: answer with a no-op */ }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
      return;
    }

    // Stateless mode: a fresh server+transport per request, all sharing the one Ledger.
    const server = buildServer(ledger, opts.agentName ?? 'agent');
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e: any) {
      if (!res.headersSent) res.writeHead(500).end(String(e?.message ?? e));
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    close: () => new Promise(r => httpServer.close(() => r())),
  };
}
