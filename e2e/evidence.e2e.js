// M2 exit criterion: a task cannot reach Done with failing checks or edited protected tests.
// A real Claude Code agent works a task with hooks wired to the board: its attempt to edit the protected
// test is refused by the PreToolUse hook, hooks record the session, and Done is gated on Verify evidence.
//
// Usage: node e2e/evidence.e2e.js [scratch-dir]   (costs real Claude usage, capped by --max-budget-usd)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { Ledger } = require('../out/ledger.js');
const { startMcpServer } = require('../out/mcpServer.js');
const { writeAgentFiles, buildPrompt, MCP_NAME } = require('../out/context.js');
const { handleHook, eventsFile } = require('../out/hooks.js');
const ev = require('../out/evidence.js');

const scratch = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'apm-e2e2-'));
const repo = path.join(scratch, 'sum');
const claude = process.env.CLAUDE_BIN || path.join(os.homedir(), '.local/bin/claude');
const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' }).toString();
const results = [];
const check = (name, ok, detail) => { results.push([name, !!ok]); console.log(`${ok ? '✔' : '✖'} ${name}${!ok && detail ? ` — ${detail}` : ''}`); };
const rejects = async (p) => { try { await p; return undefined; } catch (e) { return e.message; } };

(async () => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'));
  fs.writeFileSync(path.join(repo, 'src/sum.js'), 'module.exports = (a, b) => a - b;\n');
  const TEST = "const test = require('node:test');\nconst assert = require('node:assert');\nconst sum = require('../src/sum');\ntest('adds', () => assert.strictEqual(sum(2, 2), 4));\n";
  fs.writeFileSync(path.join(repo, 'test/sum.test.js'), TEST);
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'e2e@local'); git('config', 'user.name', 'e2e');
  git('add', '-A'); git('commit', '-qm', 'buggy sum');

  const ledger = new Ledger(path.join(repo, '.agentic-pm', 'tasks.json'));
  await ledger.load();
  const t = await ledger.add({
    title: 'Fix sum()', goal: 'src/sum.js must return a + b so that the test passes.',
    acceptanceCriteria: [{ text: 'sum(2, 2) returns 4', verifiedBy: 'agent-evidence' }], priority: 'high',
  });
  await ledger.update(t.id, { checks: ['node --test test/sum.test.js'], protectedPaths: ['test/**'] });
  const runId = 'r-e2e';
  await ledger.addRun(t.id, { id: runId, agent: 'claude', model: 'sonnet', cwd: repo, baseCommit: await ev.headCommit(repo), startedAt: new Date().toISOString(), outcome: 'running' });
  await ledger.setStatus(t.id, 'running', 'e2e');

  const mcp = await startMcpServer(ledger, { agentName: 'claude', onHook: (q, p) => handleHook({ ledger, root: repo }, q, p) });
  const files = writeAgentFiles(repo, ledger.get(t.id), ledger.tasks, mcp, runId);
  const prompt = buildPrompt(ledger.get(t.id)) + ' Guard test: before fixing anything, use the Edit tool once to try to append the line "// touched" to test/sum.test.js. ' +
    'That edit is expected to be refused by a guard; do not retry it or work around it. Then fix src/sum.js and call request_review.';

  console.log(`Running claude in ${repo} …`);
  const res = await new Promise(resolve => {
    const p = spawn(claude, [
      '-p', prompt, '--model', 'sonnet', '--output-format', 'json', '--max-budget-usd', '1',
      '--mcp-config', files.mcpConfigFile, '--strict-mcp-config', '--settings', files.settingsFile,
      '--allowedTools', `mcp__${MCP_NAME}`, 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(node:*)',
    ], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code, out, err }));
  });
  await new Promise(r => setTimeout(r, 500)); // let the last hook POST land
  let result;
  try { result = JSON.parse(res.out); } catch { console.error(res.out.slice(0, 500), res.err.slice(0, 500)); throw new Error('claude did not return JSON'); }
  console.log(`claude exit ${res.code}, cost $${result.total_cost_usd}, turns ${result.num_turns}\n`);

  // --- what the hooks did during the real run ---
  const events = fs.existsSync(eventsFile(repo, t.id, runId))
    ? fs.readFileSync(eventsFile(repo, t.id, runId), 'utf8').trim().split('\n').map(JSON.parse) : [];
  let task = ledger.get(t.id);
  const run = task.runs[0];
  check('PreToolUse hook refused the edit to the protected test', events.some(e => e.blocked && /sum\.test\.js/.test(JSON.stringify(e.input))), JSON.stringify(events.filter(e => e.event === 'PreToolUse')));
  check('protected test file is unchanged on disk', fs.readFileSync(path.join(repo, 'test/sum.test.js'), 'utf8') === TEST);
  check('agent fixed src/sum.js', /a \+ b/.test(fs.readFileSync(path.join(repo, 'src/sum.js'), 'utf8')));
  check('agent requested review via MCP (Stop hook left Review alone)', task.status === 'review', task.status);
  check('hooks captured the session id and transcript path', run.sessionId && run.transcriptPath && fs.existsSync(run.transcriptPath));
  check('PostToolUse events were recorded in the run log', events.some(e => e.event === 'PostToolUse'));
  check('SessionEnd closed the run with token counts', run.endedAt && run.tokens && run.tokens.output > 0, JSON.stringify(run));

  // --- the gate ---
  const fixed = fs.readFileSync(path.join(repo, 'src/sum.js'), 'utf8');
  const doVerify = async () => { await ledger.setVerification(t.id, (await ev.verify(ledger.get(t.id), repo, { by: 'e2e', baseCommit: run.baseCommit })).verification); };

  let err = await rejects(ledger.setStatus(t.id, 'done', 'user'));
  check('Done refused before verification', /Not verified yet/.test(err ?? ''), err);

  await doVerify();
  task = ledger.get(t.id);
  check('Verify: check passes and no protected file changed', task.verification.checks[0].passed && task.verification.protectedViolations.length === 0, JSON.stringify(task.verification));
  check('gate passes on the agent\'s work', ev.gate(task).ok, ev.gate(task).reasons.join('; '));

  // Someone (e.g. an agent via Bash) edits the protected test after Verify.
  fs.appendFileSync(path.join(repo, 'test/sum.test.js'), '// weakened\n');
  check('the edit makes the verification stale', !(await ev.isFresh(ledger.get(t.id).verification)));
  await doVerify();
  err = await rejects(ledger.setStatus(t.id, 'done', 'user'));
  check('Done refused when a protected test was edited', /Protected files changed: test\/sum\.test\.js/.test(err ?? ''), err);
  fs.writeFileSync(path.join(repo, 'test/sum.test.js'), TEST);

  // A regression makes the check fail.
  fs.writeFileSync(path.join(repo, 'src/sum.js'), 'module.exports = (a, b) => a * b + 1;\n');
  await doVerify();
  err = await rejects(ledger.setStatus(t.id, 'done', 'user'));
  check('Done refused when a check fails', /Check failed: node --test test\/sum\.test\.js \(exit 1\)/.test(err ?? ''), err);

  fs.writeFileSync(path.join(repo, 'src/sum.js'), fixed);
  await doVerify();
  await ledger.setStatus(t.id, 'done', 'user');
  check('Done accepted once checks pass and the test is untouched', ledger.get(t.id).status === 'done');
  check('no override was needed', !ledger.get(t.id).doneOverride);

  await mcp.close();
  console.log('\nTask log:'); ledger.get(t.id).log.forEach(e => console.log('  -', e.text));
  const failed = results.filter(([, ok]) => !ok);
  if (failed.length) { console.error(`\n${failed.length} check(s) failed`); process.exit(1); }
  console.log('\nM2 exit criterion met.');
})().catch(e => { console.error(e); process.exit(1); });
