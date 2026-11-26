// M1 exit criterion: a real Claude Code agent completes a task end-to-end, reporting ONLY via MCP,
// with dependencies respected and task context injected by the SessionStart hook.
//
// Usage: node e2e/agent-mcp.e2e.js <scratch-dir>
// Costs real Claude usage (capped with --max-budget-usd). Uses the user's installed `claude` CLI.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const assert = require('node:assert/strict');
const { Ledger } = require('../out/ledger.js');
const { startMcpServer } = require('../out/mcpServer.js');
const { writeAgentFiles, buildPrompt, MCP_NAME } = require('../out/context.js');

const scratch = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'apm-e2e-'));
const repo = path.join(scratch, 'play');
const claude = process.env.CLAUDE_BIN || path.join(os.homedir(), '.local/bin/claude');

(async () => {
  fs.rmSync(repo, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', path.join(os.homedir(), 'code/agentic-pm-playground'), repo]);
  fs.rmSync(path.join(repo, '.agentic-pm'), { recursive: true, force: true });

  const ledger = new Ledger(path.join(repo, '.agentic-pm', 'tasks.json'));
  await ledger.load();
  const port = await ledger.add({
    title: 'Read the server port from the PORT environment variable',
    goal: 'src/server.js must listen on process.env.PORT when set, falling back to 3000.',
    acceptanceCriteria: ['server.js uses process.env.PORT with a 3000 fallback', 'The TODO comment about the port is removed'],
    priority: 'high',
  });
  const blocked = await ledger.add({ title: 'Document PORT in README', dependsOn: [port.id] });
  await ledger.addMemory(port.id, 'constraint', 'Do not add any npm dependencies.', 'e2e');
  await ledger.setStatus(port.id, 'running', 'e2e');

  const mcp = await startMcpServer(ledger, { agentName: 'claude' });
  const files = writeAgentFiles(repo, ledger.get(port.id), ledger.tasks, mcp);
  const before = JSON.stringify(ledger.tasks);

  console.log(`Running claude in ${repo} …`);
  const res = await new Promise(resolve => {
    const { spawn } = require('child_process');
    const p = spawn(claude, [
      '-p', buildPrompt(ledger.get(port.id)),
      '--model', 'sonnet',
      '--output-format', 'json',
      '--max-budget-usd', '1',
      '--mcp-config', files.mcpConfigFile,
      '--strict-mcp-config',
      '--settings', files.settingsFile,
      '--allowedTools', `mcp__${MCP_NAME}`, 'Read', 'Edit', 'Write', 'Glob', 'Grep',
    ], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code, out, err }));
  });
  await mcp.close();

  let result;
  try { result = JSON.parse(res.out); } catch { console.error('claude output:', res.out.slice(0, 500), res.err.slice(0, 500)); throw new Error('claude did not return JSON'); }
  console.log(`claude exit ${res.code}, cost $${result.total_cost_usd}, turns ${result.num_turns}`);

  const t = ledger.get(port.id);
  const server = fs.readFileSync(path.join(repo, 'src/server.js'), 'utf8');
  const tasksOnDisk = JSON.parse(fs.readFileSync(ledger.file, 'utf8'));
  const checks = [
    ['agent moved task to Review via MCP', t.status === 'review'],
    ['status change attributed to claude', t.log.some(e => /→ review \(by claude\)/.test(e.text))],
    ['agent did not mark it done', t.status !== 'done'],
    ['code change made (process.env.PORT)', /process\.env\.PORT/.test(server)],
    ['TODO about the port removed', !/TODO: read the port/.test(server)],
    ['dependent task untouched and still blocked', ledger.get(blocked.id).status === 'ready'],
    ['tasks.json changed only through the ledger (valid v2 on disk)', tasksOnDisk.version === 2 && before !== JSON.stringify(ledger.tasks)],
    ['acceptance criteria reported', t.spec.acceptanceCriteria.some(c => c.status === 'met')],
  ];
  const optional = [
    ['agent logged progress or memory via MCP', t.log.some(e => e.text.startsWith('claude:')) || t.memory.some(m => m.author === 'claude')],
  ];
  for (const [name, ok] of checks) console.log(`${ok ? '✔' : '✖'} ${name}`);
  for (const [name, ok] of optional) console.log(`${ok ? '✔' : '·'} (optional) ${name}`);
  console.log('\nFinal task log:'); t.log.forEach(e => console.log('  -', e.text));
  console.log('Criteria:', t.spec.acceptanceCriteria.map(c => `${c.id}=${c.status}${c.evidence ? ` (${c.evidence.slice(0, 80)})` : ''}`).join('; '));
  const failed = checks.filter(([, ok]) => !ok);
  if (failed.length) { console.error(`\n${failed.length} check(s) failed`); process.exit(1); }
  console.log('\nM1 exit criterion met.');
})().catch(e => { console.error(e); process.exit(1); });
