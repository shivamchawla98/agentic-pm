// Drives the MCP server with the official MCP client over real HTTP.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { Ledger } = require('../out/ledger.js');
const { startMcpServer } = require('../out/mcpServer.js');

async function setup() {
  const l = new Ledger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apm-mcp-')), 'tasks.json'));
  await l.load();
  const base = await l.add({ title: 'Base', priority: 'low' });
  const feat = await l.add({ title: 'Feature', priority: 'high', acceptanceCriteria: ['Works', 'Tested'], dependsOn: [base.id] });
  const srv = await startMcpServer(l, { agentName: 'test-agent' });
  const client = new Client({ name: 't', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(srv.url), {
    requestInit: { headers: { Authorization: `Bearer ${srv.token}` } },
  }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content[0].text, isError: !!r.isError };
  };
  return { l, base, feat, srv, client, call, done: async () => { await client.close(); await srv.close(); } };
}

test('mcp: rejects requests without the bearer token', async () => {
  const { srv, done } = await setup();
  const res = await fetch(srv.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
  await done();
});

test('mcp: lists the eight tools', async () => {
  const { client, done } = await setup();
  const names = (await client.listTools()).tools.map(t => t.name).sort();
  assert.deepEqual(names, ['add_memory', 'create_subtask', 'get_task', 'list_tasks', 'next_ready_task', 'report_progress', 'request_review', 'update_status']);
  await done();
});

test('mcp: next_ready_task respects dependencies; blocked task cannot start', async () => {
  const { base, feat, call, done } = await setup();
  assert.equal(JSON.parse((await call('next_ready_task')).text).id, base.id); // feat is high but blocked
  const r = await call('update_status', { id: feat.id, status: 'running' });
  assert.equal(r.isError, true);
  assert.match(r.text, /blocked by/);
  await done();
});

test('mcp: agents cannot mark done; full flow progress → memory → review', async () => {
  const { l, base, call, done } = await setup();
  const denied = await call('update_status', { id: base.id, status: 'done' });
  assert.equal(denied.isError, true);
  assert.equal((await call('update_status', { id: base.id, status: 'running' })).isError, false);
  await call('report_progress', { id: base.id, text: 'Halfway' });
  await call('add_memory', { id: base.id, kind: 'decision', text: 'Keep API stable' });
  const ctx = (await call('get_task', { id: base.id })).text;
  assert.match(ctx, /\[decision\] Keep API stable/);
  const rev = await call('request_review', { id: base.id, summary: 'Implemented' });
  assert.match(rev.text, /in Review/);
  const t = l.get(base.id);
  assert.equal(t.status, 'review');
  assert.ok(t.log.some(e => e.text === 'test-agent: Halfway'));
  assert.ok(t.log.some(e => /running → review \(by test-agent\): Implemented/.test(e.text)));
  await done();
});

test('mcp: request_review records per-criterion evidence and flags unmet ones', async () => {
  const { l, feat, call, done } = await setup();
  const r = await call('request_review', { id: feat.id, summary: 's', criteria: [{ id: 'ac1', met: true, evidence: 'curl shows 200' }] });
  assert.match(r.text, /not reported as met: ac2/);
  const ac = l.get(feat.id).spec.acceptanceCriteria;
  assert.deepEqual(ac.map(c => [c.id, c.status, c.evidence]), [['ac1', 'met', 'curl shows 200'], ['ac2', 'pending', undefined]]);
  await done();
});

test('mcp: create_subtask blocks the parent until the subtask is done', async () => {
  const { l, base, call, done } = await setup();
  const sub = JSON.parse((await call('create_subtask', { parentId: base.id, title: 'Sub', acceptanceCriteria: ['x'] })).text);
  assert.deepEqual(l.get(base.id).dependsOn, [sub.id]);
  assert.equal(l.get(sub.id).source.parentId, base.id);
  assert.equal(JSON.parse((await call('next_ready_task')).text).id, sub.id);
  await done();
});

test('mcp: unknown task ids return a tool error, not a crash', async () => {
  const { call, done } = await setup();
  const r = await call('get_task', { id: 'nope' });
  assert.equal(r.isError, true);
  assert.match(r.text, /No task with id/);
  await done();
});
