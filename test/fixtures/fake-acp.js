#!/usr/bin/env node
// Minimal ACP agent: initialize → session/new → session/prompt. Streams updates, asks permission twice
// (edit, then execute), and, when given an HTTP MCP server, calls the board's request_review through it.
const readline = require('readline');
const path = require('path');
const sdk = p => require(path.join(__dirname, '..', '..', 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', p));
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let next = 100; const waiting = new Map();
const ask = (method, params) => new Promise(r => { const id = next++; waiting.set(id, r); send({ id, method, params }); });
let mcpServers = [];
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const m = JSON.parse(line);
  if (m.id !== undefined && !m.method) { waiting.get(m.id)?.(m.result); return; }
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: process.env.FAKE_NO_HTTP ? false : true } } } });
  else if (m.method === 'session/new') { mcpServers = m.params.mcpServers; send({ id: m.id, result: { sessionId: 'acp-s1' } }); }
  else if (m.method === 'session/prompt') {
    const sid = m.params.sessionId;
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking at ' } });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the task.' } });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit src/sum.js', kind: 'edit', status: 'pending' });
    const p1 = await ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: 't1', title: 'Edit src/sum.js', kind: 'edit' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 't2', title: 'rm -rf /tmp/x', kind: 'execute', status: 'pending' });
    const p2 = await ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: 't2', title: 'rm -rf /tmp/x', kind: 'execute' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `perm1=${p1.outcome.optionId} perm2=${p2.outcome.optionId} port=${process.env.PORT}` } });
    const s = mcpServers.find(x => x.type === 'http');
    if (s && process.env.FAKE_TASK) {
      const { Client } = sdk('client/index.js');
      const { StreamableHTTPClientTransport } = sdk('client/streamableHttp.js');
      const headers = Object.fromEntries(s.headers.map(h => [h.name, h.value]));
      const c = new Client({ name: 'fake-acp', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers } }));
      await c.callTool({ name: 'request_review', arguments: { id: process.env.FAKE_TASK, summary: 'done via ACP', criteria: [] } });
      await c.close();
    }
    update(sid, { sessionUpdate: 'usage_update', used: 52000, size: 200000 });
    update(sid, { sessionUpdate: 'usage_update', used: 53000, size: 200000, cost: { amount: 0.0615, currency: 'USD' } });
    send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 340, cachedReadTokens: 5000, cachedWriteTokens: 800, totalTokens: 6152 } } });
  } else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'nope' } });
});
