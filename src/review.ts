// Review & evidence-gated Done (PRD R10, R11): Verify, the Done decision, Accept / Request changes / Reject,
// and the per-task review panel.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { TaskStore } from './store';
import { Task, Verification } from './schema';
import { LedgerError } from './ledger';
import {
  gate, verify, isFresh, changedFiles, diffSince, headCommit, git, taskCwd, taskBase, protectedViolations,
} from './evidence';
import { launchAgent } from './agent';
import { taskVars } from './env';
import { mergeBranch, removeAgent, worktreeInstructions } from './worktrees';
import { reviewHtml } from './reviewHtml';

const MAX_DIFF = 400 * 1024;

function verificationFile(root: string, taskId: string) {
  return path.join(root, '.agentic-pm', 'runs', taskId, 'verification.json');
}

/** Base for the task's diff: its first run's HEAD, else (isolated) the fork point from the main checkout. */
async function baseFor(task: Task, root: string, cwd: string): Promise<string> {
  const b = taskBase(task, cwd);
  if (b) return b;
  if (cwd !== root) {
    const main = await headCommit(root);
    if (main) {
      const mb = await git(['merge-base', 'HEAD', main], cwd);
      if (mb.code === 0) return mb.stdout.trim();
    }
  }
  return 'HEAD';
}

const needsVerify = (t: Task) => t.checks.length > 0 || t.protectedPaths.length > 0;

/** Runs the task's checks and the protected-files diff check, records the result (PRD R10). */
export async function verifyTask(store: TaskStore, task: Task, opts: { by?: string; quiet?: boolean } = {}): Promise<Verification | undefined> {
  const root = store.root?.fsPath;
  if (!root || !store.ledger) return;
  if (!vscode.workspace.isTrusted) {
    vscode.window.showWarningMessage('Agentic PM: Verify runs the task\'s check commands, so the workspace must be trusted first.');
    return;
  }
  const t = store.get(task.id) ?? task;
  const cwd = taskCwd(t, root);
  try {
    const base = await baseFor(t, root, cwd);
    const res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Verifying "${t.title}"` },
      p => verify(t, cwd, { by: opts.by ?? 'user', baseCommit: base, env: taskVars(t), onProgress: m => p.report({ message: m }) }));
    fs.mkdirSync(path.dirname(verificationFile(root, t.id)), { recursive: true });
    fs.writeFileSync(verificationFile(root, t.id), JSON.stringify({ at: res.verification.at, outputs: res.outputs }, null, 2));
    await store.ledger.setVerification(t.id, res.verification);
    if (!opts.quiet) {
      const g = gate(store.get(t.id)!);
      const failed = res.verification.checks.filter(c => !c.passed).length;
      const msg = `Verified "${t.title}": ${res.verification.checks.length - failed}/${res.verification.checks.length} checks passed` +
        (res.verification.protectedViolations.length ? `, protected files changed: ${res.verification.protectedViolations.join(', ')}` : '') +
        (g.ok ? ' — ready to accept.' : '.');
      const show = g.ok ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
      show(`Agentic PM — ${msg}`, 'Open review').then(p => { if (p) ReviewPanel.show(store, t); });
    }
    return res.verification;
  } catch (e: any) {
    vscode.window.showErrorMessage(`Agentic PM: verification failed to run. ${e?.message ?? e}`);
  }
}

/** Everything still standing between the task and Done, including "files changed after Verify". */
async function outstanding(t: Task): Promise<string[]> {
  const reasons = [...gate(t).reasons];
  if (needsVerify(t) && t.verification && !(await isFresh(t.verification))) {
    reasons.push('Files changed after the last verification: run Verify again');
  }
  return reasons;
}

/** Asks the human how to proceed when evidence is missing: Verify now, open the review, or override with a reason. */
async function decideDone(store: TaskStore, task: Task): Promise<{ proceed: boolean; override?: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = store.get(task.id);
    if (!t) return { proceed: false };
    const reasons = await outstanding(t);
    if (!reasons.length) return { proceed: true };
    const buttons = [...(needsVerify(t) ? ['Verify now'] : []), 'Open review', 'Override…'];
    const pick = await vscode.window.showWarningMessage(`"${t.title}" can't be marked Done yet`,
      { modal: true, detail: reasons.map(r => `• ${r}`).join('\n') }, ...buttons);
    if (pick === 'Verify now') { await verifyTask(store, t, { quiet: true }); continue; }
    if (pick === 'Open review') { ReviewPanel.show(store, t); return { proceed: false }; }
    if (pick === 'Override…') {
      const reason = await vscode.window.showInputBox({
        title: `Mark "${t.title}" Done without the evidence`,
        prompt: 'Why? This is logged on the task.',
        validateInput: v => v.trim() ? null : 'A reason is required',
      });
      return reason?.trim() ? { proceed: true, override: reason.trim() } : { proceed: false };
    }
    return { proceed: false };
  }
  return { proceed: false };
}

async function setDone(store: TaskStore, id: string, note: string | undefined, override?: string) {
  try { await store.ledger!.setStatus(id, 'done', 'user', note, { override }); return true; }
  catch (e: any) { vscode.window.showErrorMessage(e instanceof LedgerError ? e.message : String(e?.message ?? e)); return false; }
}

/** Installed as store.doneGuard: every "move to Done" from the UI comes here. */
export async function markDone(store: TaskStore, task: Task) {
  const d = await decideDone(store, task);
  if (d.proceed) await setDone(store, task.id, undefined, d.override);
}

/** Accept: gate → merge the branch (isolated tasks) → Done. */
export async function acceptTask(store: TaskStore, task: Task) {
  const d = await decideDone(store, task);
  if (!d.proceed) return;
  const t = store.get(task.id)!;
  const isolated = !!(t.branch && t.worktree);
  if (isolated && !(await mergeBranch(store, t))) return;
  if (!(await setDone(store, t.id, 'Accepted in review', d.override))) return;
  if (isolated) {
    const clean = await vscode.window.showInformationMessage(`Merged ${t.branch}. Remove its worktree?`, 'Remove worktree', 'Keep');
    if (clean === 'Remove worktree') await removeAgent(store, store.get(t.id)!, { skipConfirm: true });
  }
}

/** Request changes: feedback becomes task memory and the agent session is resumed with it. */
export async function requestChanges(store: TaskStore, task: Task, feedback: string) {
  const root = store.root?.fsPath;
  if (!root || !feedback.trim()) return;
  await store.addMemory(task.id, 'note', `Review feedback: ${feedback.trim()}`, 'user');
  const t = store.get(task.id)!;
  const cwd = taskCwd(t, root);
  const last = [...t.runs].reverse().find(r => r.cwd === cwd && r.sessionId);
  await launchAgent(store, t, {
    cwd,
    resume: last?.sessionId,
    // A session can only be resumed by the agent that created it.
    agent: last && last.agent !== 'manual' ? last.agent : undefined,
    feedback,
    extra: cwd !== root && t.branch ? worktreeInstructions(t.branch) : undefined,
  });
}

/** Reject: the attempt is recorded as a failed approach so the next run avoids it; the branch is kept. */
export async function rejectTask(store: TaskStore, task: Task, reason: string) {
  if (!reason.trim()) return;
  await store.addMemory(task.id, 'failed-approach', `Rejected in review: ${reason.trim()}`, 'user');
  try { await store.ledger!.setStatus(task.id, 'failed', 'user', `Rejected: ${reason.trim()}`); }
  catch (e: any) { vscode.window.showErrorMessage(String(e?.message ?? e)); }
}

// ---------- the panel ----------

export interface ReviewData {
  task: Task;
  gate: ReturnType<typeof gate>;
  fresh: boolean | null;
  isolated: boolean;
  cwd: string;
  base: string;
  changed: { path: string; protected: boolean }[];
  diff: string;
  diffTruncated: boolean;
  outputs: { command: string; output: string }[];
}

export async function collectReview(store: TaskStore, task: Task): Promise<ReviewData> {
  const root = store.root!.fsPath;
  const cwd = taskCwd(task, root);
  const base = await baseFor(task, root, cwd);
  let files: string[] = [];
  let diff = '';
  try { files = await changedFiles(cwd, base); diff = await diffSince(cwd, base); } catch { /* not a git repo */ }
  const prot = new Set(protectedViolations(files, task.protectedPaths));
  let outputs: ReviewData['outputs'] = [];
  try {
    const saved = JSON.parse(fs.readFileSync(verificationFile(root, task.id), 'utf8'));
    if (saved.at === task.verification?.at) outputs = saved.outputs ?? [];
  } catch { /* none yet */ }
  return {
    task, gate: gate(task),
    fresh: task.verification ? await isFresh(task.verification) : null,
    isolated: cwd !== root, cwd, base,
    changed: files.map(p => ({ path: p, protected: prot.has(p) })),
    diff: diff.length > MAX_DIFF ? diff.slice(0, MAX_DIFF) : diff,
    diffTruncated: diff.length > MAX_DIFF,
    outputs,
  };
}

/** One editor tab per task: spec, criteria + evidence, checks, changed files, diff, runs (PRD R11). */
export class ReviewPanel {
  private static open = new Map<string, ReviewPanel>();
  private disposables: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | undefined;
  private last: ReviewData | undefined;

  static show(store: TaskStore, task: Task) {
    const existing = ReviewPanel.open.get(task.id);
    if (existing) { existing.panel.reveal(); existing.refresh(); return; }
    const panel = vscode.window.createWebviewPanel('agenticPm.review', `Review: ${task.title}`, vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [],
    });
    panel.iconPath = new vscode.ThemeIcon('eye');
    ReviewPanel.open.set(task.id, new ReviewPanel(panel, store, task.id));
  }

  private constructor(private panel: vscode.WebviewPanel, private store: TaskStore, private id: string) {
    let n = '';
    for (let i = 0; i < 32; i++) n += 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)];
    panel.webview.html = reviewHtml(panel.webview.cspSource, n);
    this.disposables.push(
      store.onDidChange(() => this.schedule()),
      panel.webview.onDidReceiveMessage(m => this.onMessage(m)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), 400);
  }

  async refresh() {
    const t = this.store.get(this.id);
    if (!t) { this.panel.webview.postMessage({ type: 'deleted' }); return; }
    this.panel.title = `Review: ${t.title}`;
    this.last = await collectReview(this.store, t);
    this.panel.webview.postMessage({ type: 'review', data: this.last });
  }

  private busy<T>(label: string, fn: () => Promise<T>) {
    this.panel.webview.postMessage({ type: 'busy', label });
    return fn().finally(() => { this.panel.webview.postMessage({ type: 'busy', label: '' }); this.refresh(); });
  }

  private async onMessage(m: any) {
    const t = this.store.get(this.id);
    if (!t && m?.type !== 'ready') return;
    switch (m?.type) {
      case 'ready': case 'refresh': await this.refresh(); break;
      case 'verify': await this.busy('Verifying…', () => verifyTask(this.store, t!)); break;
      case 'accept': await this.busy('Accepting…', () => acceptTask(this.store, t!)); break;
      case 'requestChanges': if (typeof m.text === 'string' && m.text.trim()) await this.busy('Starting agent…', () => requestChanges(this.store, t!, m.text)); break;
      case 'reject': if (typeof m.reason === 'string' && m.reason.trim()) await this.busy('Rejecting…', () => rejectTask(this.store, t!, m.reason)); break;
      case 'confirm': await this.store.ledger?.confirmCriterion(t!.id, String(m.id), !!m.confirmed).catch(e => vscode.window.showErrorMessage(e.message)); break;
      case 'confirmAll':
        for (const c of t!.spec.acceptanceCriteria.filter(c => c.status === 'met' && !c.confirmed)) await this.store.ledger?.confirmCriterion(t!.id, c.id, true);
        break;
      case 'openFile': {
        const cwd = this.last?.cwd ?? taskCwd(t!, this.store.root!.fsPath);
        const f = path.join(cwd, String(m.path));
        if (!f.startsWith(cwd + path.sep)) return;
        if (fs.existsSync(f)) await vscode.window.showTextDocument(vscode.Uri.file(f), { preview: true });
        else vscode.window.showInformationMessage(`${m.path} was deleted.`);
        break;
      }
      case 'openDiff': {
        const d = await collectReview(this.store, t!);
        const full = d.diffTruncated ? await diffSince(d.cwd, d.base) : d.diff;
        const doc = await vscode.workspace.openTextDocument({ content: full || '# no changes', language: 'diff' });
        await vscode.window.showTextDocument(doc, { preview: true });
        break;
      }
      case 'openTranscript': {
        const r = t!.runs.find(x => x.id === m.runId);
        if (r?.transcriptPath && fs.existsSync(r.transcriptPath)) await vscode.window.showTextDocument(vscode.Uri.file(r.transcriptPath), { preview: true });
        else vscode.window.showInformationMessage('No transcript recorded for that run.');
        break;
      }
      case 'openDetails': await vscode.commands.executeCommand('agenticPm.editTaskDetails', { kind: 'task', task: t }); break;
    }
  }

  private dispose() {
    clearTimeout(this.timer);
    ReviewPanel.open.delete(this.id);
    this.disposables.forEach(d => d.dispose());
  }
}
