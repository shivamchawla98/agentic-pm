import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { TaskStore } from './store';
import { Task, TrackerRef, SpecFormat } from './schema';
import { Integrations } from './integrations';
import { githubTracker, linearTracker, linearGql, GhRunner } from './trackers';
import { collect, apply, allOps, Trackers, Collected } from './syncEngine';
import { describeOp, trackerRef, resolveConflict, evidenceMarkdown, SyncOp } from './sync';
import { envWithPath, run } from './proc';
import { detectMarkdownFormat, importSpecFile, SPEC_GLOBS } from './specImport';

const LABEL: Record<TrackerRef['tracker'], string> = { github: 'GitHub', linear: 'Linear' };
const cfg = () => vscode.workspace.getConfiguration('agenticPm');

export function ghRunner(cwd: string): GhRunner {
  return (args, input) => new Promise(resolve => {
    const p = spawn('gh', args, { cwd, env: envWithPath(), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', d => stdout += d);
    p.stderr.on('data', d => stderr += d);
    p.on('error', e => resolve({ code: 127, stdout, stderr: e.message }));
    p.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
    p.stdin.end(input ?? '');
  });
}

async function trackers(store: TaskStore, integrations: Integrations): Promise<Trackers> {
  const root = store.root!.fsPath;
  const out: Trackers = { github: githubTracker(ghRunner(root)) };
  const token = await integrations.token('linear');
  if (token) out.linear = linearTracker(linearGql(token));
  return out;
}

function autoSync(tracker: TrackerRef['tracker']): boolean {
  return !!cfg().get<Record<string, boolean>>('autoSync', {})?.[tracker];
}

/**
 * Two-way sync (PRD R21): pulls title/owner changes, surfaces conflicts, and proposes writes (sub-issues,
 * status, PR link, evidence + cost report). Writes go out only after confirmation, except for trackers the
 * user opted into auto-sync (agenticPm.autoSync).
 */
export async function syncTrackers(store: TaskStore, integrations: Integrations, opts: { only?: string[]; quiet?: boolean } = {}) {
  if (!store.root || !store.ledger) return;
  const linked = store.tasks.filter(t => trackerRef(t) && (!opts.only || opts.only.includes(t.id)));
  if (!linked.length) {
    if (!opts.quiet) vscode.window.showInformationMessage('Agentic PM: no tasks are linked to GitHub or Linear issues. Import issues first.');
    return;
  }
  const tr = await trackers(store, integrations);
  const c: Collected = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Agentic PM: checking ${linked.length} linked issue(s)…` },
    () => collect(store.ledger!, tr, opts.only));
  const ops = allOps(c);
  for (const e of c.errors) vscode.window.showWarningMessage(`Agentic PM: could not fetch the issue for "${store.get(e.taskId)?.title}": ${e.error.slice(0, 200)}`);
  if (c.skipped.length && !opts.quiet) vscode.window.showWarningMessage(`Agentic PM: ${c.skipped.length} Linear-linked task(s) skipped: connect Linear first.`);

  let accepted = new Set<SyncOp>();
  const auto = ops.filter(o => autoSync((o.kind === 'create_subtask' ? o.parent : o.ref).tracker));
  auto.forEach(o => accepted.add(o));
  const ask = ops.filter(o => !accepted.has(o));
  if (ask.length) {
    const picks = await vscode.window.showQuickPick(
      ask.map(op => ({ label: describeOp(op, store.tasks), description: store.get(op.taskId)?.title, picked: true, op,
        detail: op.kind === 'comment' ? op.body.split('\n').filter(Boolean).slice(1, 4).join(' · ').slice(0, 160) : undefined })),
      { canPickMany: true, title: `Write ${ask.length} change(s) to ${[...new Set(ask.map(o => LABEL[(o.kind === 'create_subtask' ? o.parent : o.ref).tracker]))].join(' and ')}? (visible to others)`, ignoreFocusOut: true });
    if (picks) picks.forEach(p => accepted.add(p.op));
    else if (!c.plans.some(p => p.pulls.length || p.conflicts.length) && !auto.length) return;
  }
  const res = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Agentic PM: syncing…' },
    () => apply(store.ledger!, tr, c, op => accepted.has(op)));
  await store.load();
  const parts = [`${res.done.length} written`, res.pulled ? `${res.pulled} pulled` : '', res.failed.length ? `${res.failed.length} failed` : '', res.conflicts ? `${res.conflicts} conflict(s)` : ''].filter(Boolean);
  if (res.failed.length) vscode.window.showErrorMessage(`Agentic PM: sync — ${parts.join(', ')}. ${res.failed[0].error.slice(0, 200)}`);
  else if (res.conflicts) {
    const pick = await vscode.window.showWarningMessage(`Agentic PM: sync — ${parts.join(', ')}. Conflicts are never overwritten; resolve them per task.`, 'Resolve conflicts');
    if (pick) await resolveConflicts(store);
  } else if (!opts.quiet || res.done.length) vscode.window.showInformationMessage(`Agentic PM: sync — ${parts.join(', ') || 'nothing to do'}.`);
}

export async function resolveConflicts(store: TaskStore) {
  const items = store.tasks.flatMap(t => (t.sync?.conflicts ?? []).map(c => ({ t, c })));
  if (!items.length) { vscode.window.showInformationMessage('Agentic PM: no sync conflicts.'); return; }
  const pick = await vscode.window.showQuickPick(items.map(i => ({ label: i.t.title, description: i.c.note, detail: `here: "${i.c.local ?? ''}" · tracker: "${i.c.remote ?? ''}"`, i })), { title: 'Resolve a sync conflict' });
  if (!pick) return;
  const { t, c } = pick.i;
  const choice = await vscode.window.showQuickPick(
    c.field === 'state'
      ? [{ label: 'Keep this task as it is', v: 'local' as const }, { label: c.note.startsWith('Closed') ? 'Cancel the task here too' : 'Reopen the task here (Ready)', v: 'remote' as const }]
      : [{ label: `Keep "${c.local ?? ''}"`, v: 'local' as const }, { label: `Use the tracker's "${c.remote ?? ''}"`, v: 'remote' as const }],
    { title: c.note });
  if (!choice) return;
  const r = resolveConflict(t, c.field, choice.v);
  await store.update(t.id, { sync: r.sync, title: r.title, owner: r.owner });
  if (c.field === 'state' && choice.v === 'remote') await store.setStatus(t.id, c.note.startsWith('Closed') ? 'cancelled' : 'ready', `Sync conflict resolved: ${c.note}`);
  await store.addLog(t.id, `Sync conflict resolved (${c.field}): ${choice.label}`);
}

/** Status changes on linked tasks trigger a sync for that task: silent with auto-sync, otherwise offered. */
export async function onLinkedStatusChange(store: TaskStore, integrations: Integrations, task: Task) {
  const ref = trackerRef(task);
  if (!ref || !['running', 'review', 'done', 'cancelled'].includes(task.status)) return;
  if (autoSync(ref.tracker)) { await syncTrackers(store, integrations, { only: [task.id], quiet: true }); return; }
  if (task.status === 'running') return; // only offer at milestones; the next sync carries "started"
  const pick = await vscode.window.showInformationMessage(
    `"${task.title}" is ${task.status === 'review' ? 'ready for review' : task.status}. Update the ${LABEL[ref.tracker]} issue (status, PR, evidence, cost)?`, `Sync to ${LABEL[ref.tracker]}`);
  if (pick) await syncTrackers(store, integrations, { only: [task.id] });
}

// ---------- PR creation (PRD R15) ----------

/** Pushes the task branch and opens a PR whose body carries the spec, evidence, checks and cost. Always confirmed. */
export async function createPullRequest(store: TaskStore, integrations: Integrations, task: Task) {
  const root = store.root?.fsPath;
  if (!root) return;
  if (!task.branch) { vscode.window.showWarningMessage('Agentic PM: this task has no branch. Run it in an isolated worktree, or start it on a branch.'); return; }
  if (task.prUrl) {
    const go = await vscode.window.showInformationMessage(`"${task.title}" already has a PR.`, 'Open PR');
    if (go) vscode.env.openExternal(vscode.Uri.parse(task.prUrl));
    return;
  }
  const remote = (await run('git', ['remote', 'get-url', 'origin'], root, 10_000)).stdout.trim();
  if (!remote) { vscode.window.showWarningMessage('Agentic PM: no "origin" remote to push to.'); return; }
  const base = (await run('git', ['branch', '--show-current'], root, 10_000)).stdout.trim() || 'main';
  const ahead = Number((await run('git', ['rev-list', '--count', `${base}..${task.branch}`], root, 10_000)).stdout.trim()) || 0;
  if (!ahead) { vscode.window.showWarningMessage(`Agentic PM: ${task.branch} has no commits that are not in ${base}.`); return; }
  const ref = trackerRef(task);
  const closes = ref?.tracker === 'github' ? `Closes #${ref.number}` : ref?.tracker === 'linear' ? `Fixes ${task.title.split(' ')[0]}` : undefined;
  const body = evidenceMarkdown(task, { closes });
  const title = task.title;
  const ok = await vscode.window.showWarningMessage(
    `Push ${task.branch} to origin and open a pull request into ${base}?`,
    { modal: true, detail: `${remote}\n${ahead} commit(s). Title: "${title}". The body includes the spec, criteria evidence, check results and cost.` },
    'Push and open PR');
  if (ok !== 'Push and open PR') return;
  const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Agentic PM: pushing and opening the PR…' }, async () => {
    const push = await run('git', ['push', '-u', 'origin', task.branch!], root, 120_000);
    if (push.code !== 0) return { error: `git push failed: ${push.stderr.slice(0, 300)}` };
    const bodyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apm-pr-')), 'body.md');
    fs.writeFileSync(bodyFile, body);
    const pr = await run('gh', ['pr', 'create', '--base', base, '--head', task.branch!, '--title', title, '--body-file', bodyFile], root, 60_000);
    fs.rmSync(path.dirname(bodyFile), { recursive: true, force: true });
    if (pr.code !== 0) return { error: `gh pr create failed: ${pr.stderr.slice(0, 300)}` };
    return { url: pr.stdout.trim().split('\n').pop()! };
  });
  if ('error' in res) { vscode.window.showErrorMessage(`Agentic PM: ${res.error}`); return; }
  await store.update(task.id, { prUrl: res.url });
  await store.addLog(task.id, `Opened pull request ${res.url}`);
  const next = await vscode.window.showInformationMessage(`Agentic PM: opened ${res.url}`, 'Open PR', ...(ref ? [`Link on ${LABEL[ref.tracker]}`] : []));
  if (next === 'Open PR') vscode.env.openExternal(vscode.Uri.parse(res.url));
  else if (next) await syncTrackers(store, integrations, { only: [task.id] });
}

// ---------- spec imports (PRD R3) ----------

export async function importSpecs(store: TaskStore) {
  const root = store.root;
  if (!root || !store.ledger) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }
  const found: { format: SpecFormat; rel: string }[] = [];
  for (const g of SPEC_GLOBS) {
    for (const uri of await vscode.workspace.findFiles(new vscode.RelativePattern(root, g.glob), '**/node_modules/**', 50)) {
      const rel = path.relative(root.fsPath, uri.fsPath);
      const format = g.format === 'taskmaster' ? 'taskmaster' : detectMarkdownFormat(fs.readFileSync(uri.fsPath, 'utf8'));
      if (!found.some(f => f.rel === rel)) found.push({ format, rel });
    }
  }
  if (!found.length) { vscode.window.showInformationMessage('Agentic PM: no Kiro (.kiro/specs/*/tasks.md), Spec Kit (specs/*/tasks.md) or Task Master (.taskmaster/tasks/tasks.json) files found.'); return; }
  const NAMES: Record<SpecFormat, string> = { kiro: 'Kiro', speckit: 'Spec Kit', taskmaster: 'Task Master' };
  const picks = await vscode.window.showQuickPick(found.map(f => ({ label: f.rel, description: NAMES[f.format], picked: true, f })), { canPickMany: true, title: 'Import tasks from spec files' });
  if (!picks?.length) return;
  let added = 0, skipped = 0;
  for (const { f } of picks) {
    try {
      const r = await importSpecFile(store.ledger, root.fsPath, f.rel, f.format);
      added += r.added; skipped += r.skipped;
    } catch (e: any) {
      vscode.window.showErrorMessage(`Agentic PM: could not import ${f.rel}: ${e.message}`);
    }
  }
  await store.load();
  vscode.window.showInformationMessage(`Agentic PM: imported ${added} task(s)${skipped ? `; ${skipped} already on the board` : ''}.`);
}
