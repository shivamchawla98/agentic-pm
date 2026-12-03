// M3 exit criteria, with real agents:
//  1. the same task runs on Claude Code and Codex (and an ACP agent when one is available),
//  2. parallel tasks that start the same server do not collide (per-task env: ports, names, setup script),
//  3. per-task cost is recorded and shown (Claude reported cost; Codex tokens, priced only if configured).
// Each agent gets an identical "Fix sum()" task in its own worktree; all run at the same time, then all are
// verified at the same time: every task's check starts the real server on its own PORT and calls it.
//
// Usage: node e2e/adapters.e2e.js   (costs real usage; Claude capped by --max-budget-usd)
//   CODEX_BIN=… (default: codex on PATH), ACP_CMD="node /path/claude-agent-acp/dist/index.js" (optional),
//   AGENTS=claude,codex,acp to choose; CODEX_MODEL=… overrides the model in ~/.codex/config.toml.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Ledger } = require('../out/ledger.js');
const { startMcpServer } = require('../out/mcpServer.js');
const { writeAgentFiles, buildPrompt, contextualPrompt } = require('../out/context.js');
const { handleHook } = require('../out/hooks.js');
const agents = require('../out/agents.js');
const { startAcp } = require('../out/acp.js');
const { RunTracker, startLineAgent } = require('../out/runner.js');
const env = require('../out/env.js');
const cost = require('../out/cost.js');
const ev = require('../out/evidence.js');
const { worktreeInstructions: worktreeInstructionsText } = require('../out/context.js');

const scratch = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'apm-e2e3-'));
const repo = path.join(scratch, 'calc');
const want = (process.env.AGENTS || 'claude,codex,acp').split(',');
const CLAUDE = process.env.CLAUDE_BIN || path.join(os.homedir(), '.local/bin/claude');
const CODEX = process.env.CODEX_BIN || agents.findBin('codex');
const ACP = process.env.ACP_CMD ? process.env.ACP_CMD.split(' ') : undefined;
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString();
const results = [];
const check = (name, ok, detail) => { results.push([name, !!ok]); console.log(`${ok ? '✔' : '✖'} ${name}${!ok && detail ? ` — ${detail}` : ''}`); };

const SERVER = `const http = require('http');
const sum = require('./src/sum');
http.createServer((q, r) => r.end(JSON.stringify({ task: process.env.APM_TASK_ID, sum: sum(2, 3) })))
  .listen(+process.env.PORT, '127.0.0.1', () => console.log('listening on ' + process.env.PORT));
`;
// Starts the real server on this task's PORT, keeps it up long enough to overlap with the other tasks' servers.
const SERVER_CHECK = `const { spawn } = require('child_process');
const p = spawn(process.execPath, ['server.js'], { stdio: ['ignore', 'pipe', 'inherit'] });
p.stdout.once('data', async () => {
  await new Promise(r => setTimeout(r, 1500));
  const body = await (await fetch('http://127.0.0.1:' + process.env.PORT)).json();
  p.kill();
  console.log(JSON.stringify(body));
  process.exit(body.task === process.env.APM_TASK_ID && body.sum === 5 ? 0 : 1);
});
p.on('exit', c => { if (c) { console.error('server exited ' + c); process.exit(2); } });
`;
const TEST = "const test = require('node:test');\nconst assert = require('node:assert');\nconst sum = require('../src/sum');\ntest('adds', () => assert.strictEqual(sum(2, 3), 5));\n";

(async () => {
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'));
  fs.writeFileSync(path.join(repo, 'src/sum.js'), 'module.exports = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(repo, 'test/sum.test.js'), TEST);
  fs.writeFileSync(path.join(repo, 'test/server.check.js'), SERVER_CHECK);
  fs.writeFileSync(path.join(repo, 'server.js'), SERVER);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.email', 'e2e@local'); git(repo, 'config', 'user.name', 'e2e');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'buggy sum');
  // Project setup script: runs once per worktree with the task env (stand-in for npm ci / db create).
  fs.mkdirSync(path.join(repo, '.agentic-pm'));
  fs.writeFileSync(path.join(repo, '.agentic-pm', 'setup.sh'), 'echo "$APM_TASK_ID $PORT $COMPOSE_PROJECT_NAME" >> "$APM_ROOT/.agentic-pm/setup.log"\n');

  const ledger = new Ledger(path.join(repo, '.agentic-pm', 'tasks.json'));
  await ledger.load();
  const mcp = await startMcpServer(ledger, { agentName: 'agent', onHook: (q, p) => handleHook({ ledger, root: repo }, q, p) });

  const roster = [];
  if (want.includes('claude')) roster.push({ agent: 'claude', model: 'sonnet' });
  if (want.includes('codex')) { if (CODEX) roster.push({ agent: 'codex', model: process.env.CODEX_MODEL || undefined }); else console.log('- codex not found; skipped (set CODEX_BIN)'); }
  if (want.includes('acp')) { if (ACP) roster.push({ agent: 'acp' }); else console.log('- no ACP agent; skipped (set ACP_CMD)'); }

  const runs = [];
  for (const r of roster) {
    const t = await ledger.add({
      title: `Fix sum() [${r.agent}]`, goal: 'src/sum.js must return a + b.',
      acceptanceCriteria: [{ text: 'sum(2, 3) returns 5', verifiedBy: 'check' }], priority: 'high',
    });
    await ledger.update(t.id, { checks: ['node --test test/sum.test.js', 'node test/server.check.js'], protectedPaths: ['test/**'], executor: { agent: r.agent, model: r.model } });
    const branch = `task/${t.id.slice(0, 6)}-${r.agent}`;
    const wt = path.join(scratch, 'calc-agents', path.basename(branch));
    git(repo, 'worktree', 'add', '-q', '-b', branch, wt);
    await ledger.update(t.id, { branch, worktree: wt });
    const p = await env.provision(repo, ledger.get(t.id), ledger.tasks, wt);
    await ledger.update(t.id, { env: p.env });
    const runId = `r-${r.agent}`;
    await ledger.addRun(t.id, { id: runId, agent: r.agent, model: r.model, cwd: wt, branch, baseCommit: await ev.headCommit(wt), startedAt: new Date().toISOString(), outcome: 'running', mode: 'headless' });
    await ledger.setStatus(t.id, 'running', 'e2e');
    runs.push({ ...r, id: t.id, runId, wt, branch, vars: p.vars, texts: [], files: writeAgentFiles(repo, ledger.get(t.id), ledger.tasks, mcp, runId) });
  }

  const portLine = 'Also run exactly this shell command once: node -e "console.log(process.env.PORT)" and put the printed number in your request_review summary as "port=<number>".';
  console.log(`Running ${runs.map(r => r.agent).join(' + ')} in parallel…`);
  const t0 = Date.now();
  await Promise.all(runs.map(async r => {
    const task = ledger.get(r.id);
    const tracker = new RunTracker({ ledger, root: repo, taskId: r.id, runId: r.runId, agent: r.agent, model: r.model });
    const onEvent = e => { tracker.event(e); if (e.kind === 'text') r.texts.push(e.text); if (e.kind === 'tool') r.tools = (r.tools ?? 0) + 1; };
    const raw = path.join(r.files.dir, `${r.runId}.jsonl`);
    const onRaw = l => fs.appendFileSync(raw, l + '\n');
    let proc;
    if (r.agent === 'claude') {
      proc = startLineAgent({
        bin: CLAUDE, cwd: r.wt, env: { ...r.vars, ...cost.otelEnv(mcp.url.replace(/\/mcp$/, '/otel'), mcp.token, r.id, r.runId) },
        args: agents.claudeArgs({ model: 'sonnet', mcpConfigFile: r.files.mcpConfigFile, settingsFile: r.files.settingsFile, headless: true, permissionMode: 'acceptEdits',
          allowedTools: ['Bash(node:*)', 'Bash(git:*)'], maxBudgetUsd: 1, prompt: `${buildPrompt(task)} ${worktreeInstructionsText(r.branch)} ${portLine}` }),
        parse: agents.parseClaudeLine, onEvent, onRaw,
      });
    } else if (r.agent === 'codex') {
      proc = startLineAgent({
        bin: CODEX, cwd: r.wt, env: { ...r.vars, [agents.CODEX_TOKEN_ENV]: mcp.token },
        args: agents.codexArgs({ model: r.model, cwd: r.wt, mcpUrl: mcp.url, headless: true, addDirs: [env.gitCommonDir(r.wt)],
          prompt: contextualPrompt(task, ledger.tasks, buildPrompt(task), `${worktreeInstructionsText(r.branch)} ${portLine}`) }),
        parse: agents.parseCodexLine, onEvent, onRaw, onStderr: s => { r.stderr = ((r.stderr ?? '') + s).slice(-4000); },
      });
    } else {
      const a = startAcp({
        command: ACP[0], args: ACP.slice(1), cwd: r.wt, env: r.vars, mcp,
        prompt: contextualPrompt(task, ledger.tasks, buildPrompt(task), `${worktreeInstructionsText(r.branch)} ${portLine}`),
        onEvent, onStderr: s => { r.stderr = ((r.stderr ?? '') + s).slice(-4000); },
        // Same choice a user would make in the permission notification: allow this task's work.
        onPermission: async req => { (r.perms ??= []).push(`${req.kind}:${req.title}`); return (req.options.find(o => o.kind === 'allow_once') ?? req.options[0]).optionId; },
      });
      proc = { done: a.done, stop: a.stop };
    }
    const killer = setTimeout(() => proc.stop(), 10 * 60_000);
    const res = await proc.done;
    clearTimeout(killer);
    await tracker.finish(res);
    r.res = res;
    console.log(`  ${r.agent}: ${res.ok ? 'ok' : 'NOT ok'} (${res.reason}) after ${Math.round((Date.now() - t0) / 1000)}s`);
  }));
  await new Promise(r => setTimeout(r, 1500)); // last hook / telemetry POSTs

  for (const r of runs) {
    const t = ledger.get(r.id);
    const run = t.runs.find(x => x.id === r.runId);
    const tag = `[${r.agent}]`;
    if (r.res && !r.res.ok) console.log(`  ${tag} last output: ${r.texts.slice(-2).join(' | ').slice(0, 400)} ${r.stderr ? '| stderr: ' + r.stderr.slice(-400) : ''}`);
    check(`${tag} fixed src/sum.js in its own worktree`, /a \+ b/.test(fs.readFileSync(path.join(r.wt, 'src/sum.js'), 'utf8')));
    check(`${tag} main checkout untouched`, /a - b/.test(fs.readFileSync(path.join(repo, 'src/sum.js'), 'utf8')));
    check(`${tag} reported through the board MCP server → Review`, t.status === 'review', `status ${t.status}; log: ${t.log.slice(-3).map(l => l.text).join(' / ')}`);
    // As Accept & merge does: commit what a sandboxed agent could not (Codex can make .git read-only).
    const byBoard = await ev.commitPending(r.wt, `Agent changes: ${t.title}`);
    if (byBoard) console.log(`  ${tag} the board committed the agent's uncommitted work (${byBoard.slice(0, 7)})`);
    check(`${tag} committed on its branch`, Number(git(repo, 'rev-list', '--count', `main..${r.branch}`).trim()) >= 1);
    const summary = t.log.map(l => l.text).join('\n');
    check(`${tag} agent saw its own PORT (${t.env.portBase})`, summary.includes(`port=${t.env.portBase}`) || r.texts.join('\n').includes(String(t.env.portBase)), summary.slice(-300));
    check(`${tag} session id recorded`, !!run.sessionId);
    if (r.agent === 'claude' || r.agent === 'acp') {
      check(`${tag} cost reported by the agent ($${run.costUsd?.toFixed(3)})`, run.costSource === 'reported' && run.costUsd > 0, JSON.stringify(run));
    } else {
      check(`${tag} tokens recorded (${run.tokens ? run.tokens.input + run.tokens.cacheRead + '/' + run.tokens.output : 'none'})`, run.tokens && run.tokens.output > 0, JSON.stringify(run));
    }
    check(`${tag} run ended and was closed out`, !!run.endedAt && run.outcome === 'review', JSON.stringify({ outcome: run.outcome, endedAt: run.endedAt }));
  }

  const ports = runs.map(r => ledger.get(r.id).env.portBase);
  check(`each task got its own port block (${ports.join(', ')})`, new Set(ports).size === runs.length);
  const setupLog = fs.readFileSync(path.join(repo, '.agentic-pm', 'setup.log'), 'utf8').trim().split('\n');
  check('setup script ran once per task with its env', setupLog.length === runs.length && runs.every(r => setupLog.some(l => l.startsWith(r.id + ' ' + ledger.get(r.id).env.portBase))), setupLog.join(' | '));

  // Verify every task at the same time: each check starts the real server on the task's PORT.
  const verified = await Promise.all(runs.map(async r => {
    const t = ledger.get(r.id);
    const v = await ev.verify(t, r.wt, { by: 'e2e', baseCommit: t.runs[0].baseCommit, env: env.taskVars(t) });
    await ledger.setVerification(r.id, v.verification);
    return { r, v };
  }));
  for (const { r, v } of verified) {
    const failed = v.verification.checks.filter(c => !c.passed);
    check(`[${r.agent}] Verify: tests + its own server pass while the others' servers run`, !failed.length,
      failed.map(c => `${c.command}: ${v.outputs.find(o => o.command === c.command)?.output.slice(-300)}`).join(' | '));
    check(`[${r.agent}] no protected file changed`, v.verification.protectedViolations.length === 0, v.verification.protectedViolations.join(', '));
    const g = ev.gate(ledger.get(r.id));
    check(`[${r.agent}] evidence gate passes`, g.ok, g.reasons.join('; '));
  }

  const s = cost.spendSummary(ledger.tasks);
  console.log(`\nPer-task cost: ${runs.map(r => { const sp = cost.taskSpend(ledger.get(r.id)); const run = ledger.get(r.id).runs[0]; return `${r.agent} ${sp.usd ? cost.costLabel(sp.usd, run.costSource) : '—'}${run.tokens ? ` (${(run.tokens.input + run.tokens.cacheRead).toLocaleString()} in / ${run.tokens.output.toLocaleString()} out)` : ''}`; }).join(' · ')}`);
  console.log(`Spend today: ${cost.fmtUsd(s.today)}${s.estimated ? ' (incl. estimates)' : ''}`);
  for (const r of runs) if (r.perms) console.log(`ACP permission requests: ${r.perms.join(' | ')}`);

  await mcp.close();
  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exit(1);
  console.log('M3 exit criteria met for: ' + runs.map(r => r.agent).join(', '));
})().catch(e => { console.error(e); process.exit(1); });
