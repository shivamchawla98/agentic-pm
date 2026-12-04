// Evidence-gated Done (PRD R10). Pure Node (no `vscode`): glob matching, the Done gate, and the
// git/process work behind "Verify" (checks + protected-path diff check + working-tree fingerprint).
import { spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Task, Verification, CheckResult, AcceptanceCriterion } from './schema';

/** Agentic PM's own bookkeeping. Never counted as an agent change; agents may not edit it directly. */
export const BOOKKEEPING_DIR = '.agentic-pm';
/** Generated per-task env file (PRD R5); never part of the agent's diff. */
export const ENV_FILE = '.env.agentic';

// ---------- globs ----------

const reCache = new Map<string, RegExp>();

/**
 * gitignore-like globs: `**` spans directories, `*` and `?` stay within one segment, a pattern without
 * a slash matches at any depth (`*.snap`, `fixtures`), and a pattern that names a directory covers its contents.
 */
export function globToRegExp(glob: string): RegExp {
  const cached = reCache.get(glob);
  if (cached) return cached;
  let g = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (g.endsWith('/')) g += '**';
  const anywhere = !g.includes('/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const out = new RegExp(`${anywhere ? '^(?:.*/)?' : '^'}${re}(?:/.*)?$`);
  reCache.set(glob, out);
  return out;
}

export function matchesGlob(file: string, glob: string): boolean {
  return globToRegExp(glob).test(file.replace(/\\/g, '/').replace(/^\.\//, ''));
}

export function protectedViolations(files: string[], globs: string[]): string[] {
  const g = globs.map(s => s.trim()).filter(Boolean);
  return g.length ? files.filter(f => g.some(p => matchesGlob(f, p))) : [];
}

// ---------- the gate ----------

export function configHash(task: Pick<Task, 'checks' | 'protectedPaths'>): string {
  return createHash('sha256').update(JSON.stringify([task.checks, task.protectedPaths])).digest('hex').slice(0, 16);
}

export interface Gate {
  /** False when the task has no checks, protected paths or criteria: Done is a plain status change. */
  required: boolean;
  ok: boolean;
  reasons: string[];
}

function checksPassed(task: Task): boolean {
  const v = task.verification;
  return !!v && task.checks.length > 0 && v.configHash === configHash(task) && v.checks.length === task.checks.length && v.checks.every(c => c.passed);
}

export function criterionSatisfied(task: Task, c: AcceptanceCriterion): boolean {
  if (c.confirmed) return true;
  if (c.verifiedBy === 'agent-evidence') return c.status === 'met';
  if (c.verifiedBy === 'check') return checksPassed(task);
  return false; // 'reviewer': a human must confirm it
}

/**
 * Can this task be marked Done on the evidence recorded in the ledger? Freshness against the working
 * tree (has anything changed since Verify?) needs git, so callers add that via `isFresh`.
 */
export function gate(task: Task): Gate {
  const needsVerify = task.checks.length > 0 || task.protectedPaths.length > 0;
  const required = needsVerify || task.spec.acceptanceCriteria.length > 0;
  const reasons: string[] = [];
  if (needsVerify) {
    const v = task.verification;
    if (!v) reasons.push('Not verified yet: run Verify to run the checks and the protected-files check');
    else if (v.configHash !== configHash(task)) reasons.push('Checks or protected paths were edited after the last verification');
    else {
      for (const c of v.checks.filter(c => !c.passed)) {
        reasons.push(`Check failed: ${c.command} (${c.timedOut ? 'timed out' : `exit ${c.exitCode}`})`);
      }
      if (v.protectedViolations.length) reasons.push(`Protected files changed: ${v.protectedViolations.join(', ')}`);
    }
  }
  for (const c of task.spec.acceptanceCriteria) {
    if (criterionSatisfied(task, c)) continue;
    const why = c.verifiedBy === 'agent-evidence' ? 'not reported as met'
      : c.verifiedBy === 'check' ? 'needs passing checks or a reviewer' : 'not confirmed by a reviewer';
    reasons.push(`Criterion ${c.id} ${why}: ${c.text}`);
  }
  return { required, ok: reasons.length === 0, reasons };
}

// ---------- git ----------

export interface Exec { code: number; stdout: string; stderr: string; }

export function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<Exec> {
  return new Promise(resolve => {
    const p = spawn('git', args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', d => stdout += d);
    p.stderr.on('data', d => stderr += d);
    p.on('error', e => resolve({ code: 127, stdout, stderr: String(e.message) }));
    p.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

const EXCLUDES = [`:(exclude)${BOOKKEEPING_DIR}`, `:(exclude)${ENV_FILE}`];

/** Files changed since `base` (committed, uncommitted, untracked), excluding Agentic PM bookkeeping. */
export async function changedFiles(cwd: string, base = 'HEAD'): Promise<string[]> {
  const tracked = await git(['diff', '--name-only', '--relative', '--no-renames', base, '--', '.', ...EXCLUDES], cwd);
  if (tracked.code !== 0) throw new Error(`git diff failed: ${tracked.stderr.trim()}`);
  const untracked = await git(['ls-files', '--others', '--exclude-standard', '--', '.', ...EXCLUDES], cwd);
  const all = [...tracked.stdout.split('\n'), ...untracked.stdout.split('\n')].map(s => s.trim()).filter(Boolean);
  return [...new Set(all)].sort();
}

/** The full diff since `base` for review (tracked files only; untracked files are listed separately). */
export async function diffSince(cwd: string, base = 'HEAD'): Promise<string> {
  const r = await git(['diff', '--no-color', '--relative', base, '--', '.', ...EXCLUDES], cwd);
  return r.code === 0 ? r.stdout : '';
}

/** Uncommitted agent work (tracked and untracked), excluding Agentic PM bookkeeping. */
export async function pendingChanges(cwd: string): Promise<string[]> {
  const r = await git(['status', '--porcelain', '--', '.', ...EXCLUDES], cwd);
  return r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
}

/**
 * Commits what an agent left uncommitted (some sandboxes, e.g. Codex workspace-write, make .git read-only).
 * Bookkeeping is never committed. Returns the commit, or undefined when there was nothing to commit.
 */
export async function commitPending(cwd: string, message: string): Promise<string | undefined> {
  if (!(await pendingChanges(cwd)).length) return undefined;
  // Stage everything, then unstage bookkeeping (an exclude pathspec errors when the path is also gitignored).
  const add = await git(['add', '-A', '--', '.'], cwd);
  if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
  await git(['reset', '-q', '--', BOOKKEEPING_DIR, ENV_FILE], cwd);
  if (!(await git(['diff', '--cached', '--quiet'], cwd)).code) return undefined;
  const c = await git(['commit', '-q', '-m', message], cwd);
  if (c.code !== 0) throw new Error(`git commit failed: ${(c.stderr || c.stdout).trim().slice(0, 300)}`);
  return headCommit(cwd);
}

export async function headCommit(cwd: string): Promise<string | undefined> {
  const r = await git(['rev-parse', 'HEAD'], cwd);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/**
 * A tree hash of the whole working state (tracked + untracked, honouring .gitignore, minus bookkeeping),
 * computed in a throwaway index so the user's staging area is untouched. Same hash ⇔ same files.
 */
export async function fingerprint(cwd: string): Promise<string> {
  const tmp = path.join(os.tmpdir(), `apm-index-${randomBytes(6).toString('hex')}`);
  try {
    const real = (await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], cwd)).stdout.trim();
    if (real && fs.existsSync(real)) fs.copyFileSync(real, tmp); // keeps the stat cache, so add -A is fast
    const env = { GIT_INDEX_FILE: tmp };
    if (!fs.existsSync(tmp)) {
      const hasHead = (await git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd)).code === 0;
      await git(hasHead ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], cwd, env);
    }
    const add = await git(['add', '-A', '--', '.'], cwd, env);
    if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
    await git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', BOOKKEEPING_DIR, ENV_FILE], cwd, env);
    const tree = await git(['write-tree'], cwd, env);
    if (tree.code !== 0) throw new Error(`git write-tree failed: ${tree.stderr.trim()}`);
    return tree.stdout.trim();
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ---------- checks ----------

export interface CheckRun { result: CheckResult; output: string; }
const MAX_OUTPUT = 64 * 1024;

/** Runs one shell command. CI=true keeps test runners out of watch mode. Output keeps the last 64 KB. */
export function runCheck(command: string, cwd: string, timeoutMs = 10 * 60_000, env: Record<string, string> = {}): Promise<CheckRun> {
  return new Promise(resolve => {
    const started = Date.now();
    const p = spawn(command, { cwd, shell: true, detached: process.platform !== 'win32', env: { ...process.env, ...env, CI: 'true', FORCE_COLOR: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    const add = (d: Buffer) => { output += d.toString(); if (output.length > MAX_OUTPUT * 2) output = output.slice(-MAX_OUTPUT); };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.platform === 'win32' ? p.kill() : process.kill(-p.pid!, 'SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    const done = (code: number | null) => {
      clearTimeout(timer);
      const exitCode = timedOut ? null : code;
      resolve({
        result: { command, exitCode, passed: exitCode === 0, durationMs: Date.now() - started, timedOut: timedOut || undefined },
        output: output.slice(-MAX_OUTPUT),
      });
    };
    p.on('error', e => { output += String(e.message); done(127); });
    p.on('close', done);
  });
}

export interface VerifyResult { verification: Verification; outputs: { command: string; output: string }[]; }

/** Runs every check (all of them, so the reviewer sees each result) and the protected-path diff check. */
export async function verify(task: Task, cwd: string, opts: { by: string; baseCommit?: string; timeoutMs?: number; onProgress?: (msg: string) => void; env?: Record<string, string> }): Promise<VerifyResult> {
  const outputs: VerifyResult['outputs'] = [];
  const checks: CheckResult[] = [];
  for (const [i, command] of task.checks.entries()) {
    opts.onProgress?.(`${command} (${i + 1}/${task.checks.length})`);
    const r = await runCheck(command, cwd, opts.timeoutMs, opts.env);
    checks.push(r.result);
    outputs.push({ command, output: r.output });
  }
  opts.onProgress?.('checking protected files');
  const files = await changedFiles(cwd, opts.baseCommit ?? 'HEAD');
  return {
    verification: {
      at: new Date().toISOString(),
      by: opts.by,
      cwd,
      baseCommit: opts.baseCommit,
      fingerprint: await fingerprint(cwd), // after the checks: a check that rewrites files is itself a change
      configHash: configHash(task),
      checks,
      changedFiles: files,
      protectedViolations: protectedViolations(files, task.protectedPaths),
    },
    outputs,
  };
}

/** Has the working tree changed since this verification? */
export async function isFresh(v: Verification): Promise<boolean> {
  if (!fs.existsSync(v.cwd)) return false;
  try { return (await fingerprint(v.cwd)) === v.fingerprint; } catch { return false; }
}

// ---------- which directory and base a task's work is in ----------

/** Where the task's changes live: its worktree if it has one, else the workspace root. */
export function taskCwd(task: Task, root: string): string {
  return task.worktree && fs.existsSync(task.worktree) ? task.worktree : root;
}

/** Base commit for review/verification: the earliest recorded run in that directory. */
export function taskBase(task: Task, cwd: string): string | undefined {
  return task.runs.find(r => r.cwd === cwd && r.baseCommit)?.baseCommit;
}
