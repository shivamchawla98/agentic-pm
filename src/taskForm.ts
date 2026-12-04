import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task, Status, STATUSES, MEMORY_KINDS, normalizeCriterion, AcceptanceCriterion } from './schema';
import { blockers } from './graph';
import { taskFormHtml } from './taskFormHtml';
import { LedgerError } from './ledger';

/** One editor tab per task with every v2 field (PRD R1). */
export class TaskFormPanel {
  private static open = new Map<string, TaskFormPanel>();
  private disposables: vscode.Disposable[] = [];

  static show(store: TaskStore, task: Task) {
    const existing = TaskFormPanel.open.get(task.id);
    if (existing) { existing.panel.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('agenticPm.task', task.title, vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [],
    });
    panel.iconPath = new vscode.ThemeIcon('checklist');
    TaskFormPanel.open.set(task.id, new TaskFormPanel(panel, store, task.id));
  }

  private constructor(private panel: vscode.WebviewPanel, private store: TaskStore, private id: string) {
    let n = '';
    for (let i = 0; i < 32; i++) n += 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)];
    panel.webview.html = taskFormHtml(panel.webview.cspSource, n);
    this.disposables.push(
      store.onDidChange(() => this.push(false)),
      panel.webview.onDidReceiveMessage(m => this.onMessage(m)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  private push(force: boolean) {
    const t = this.store.get(this.id);
    if (!t) { this.panel.webview.postMessage({ type: 'deleted' }); return; }
    this.panel.title = t.title;
    this.panel.webview.postMessage({
      type: 'task', force, task: t,
      blockedBy: blockers(t, this.store.tasks).map(b => b.title),
      others: this.store.tasks.filter(o => o.id !== t.id).map(o => ({ id: o.id, title: o.title, status: o.status })),
    });
  }

  private async onMessage(m: any) {
    const ledger = this.store.ledger;
    switch (m?.type) {
      case 'ready': this.push(true); break;
      case 'save': {
        if (!ledger) return;
        try {
          const d = m.data;
          const t = ledger.require(this.id);
          const crit = (d.patch?.spec?.acceptanceCriteria ?? []).map(normalizeCriterion).filter(Boolean) as AcceptanceCriterion[];
          const p = d.patch ?? {};
          await ledger.update(t.id, {
            title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : t.title,
            description: typeof p.description === 'string' ? p.description : undefined,
            priority: ['high', 'medium', 'low'].includes(p.priority) ? p.priority : t.priority,
            owner: typeof p.owner === 'string' ? p.owner : undefined,
            executor: p.executor && ['claude', 'codex', 'acp', 'manual'].includes(p.executor.agent)
              ? { agent: p.executor.agent, model: typeof p.executor.model === 'string' ? p.executor.model : undefined } : undefined,
            budget: p.budget ? {
              maxUsd: Number.isFinite(p.budget.maxUsd) ? p.budget.maxUsd : undefined,
              maxTurns: Number.isFinite(p.budget.maxTurns) ? p.budget.maxTurns : undefined,
            } : undefined,
            labels: Array.isArray(d.patch.labels) ? d.patch.labels.map(String) : t.labels,
            checks: Array.isArray(d.patch.checks) ? d.patch.checks.map(String) : t.checks,
            protectedPaths: Array.isArray(d.patch.protectedPaths) ? d.patch.protectedPaths.map(String) : t.protectedPaths,
            spec: {
              goal: typeof p.spec?.goal === 'string' ? p.spec.goal : undefined,
              design: typeof p.spec?.design === 'string' ? p.spec.design : undefined,
              acceptanceCriteria: crit,
            },
          });
          const deps: string[] = Array.isArray(d.dependsOn) ? d.dependsOn.map(String) : t.dependsOn;
          if (deps.join() !== t.dependsOn.join()) await ledger.setDependsOn(t.id, deps);
          if (STATUSES.includes(d.status) && d.status !== t.status) {
            if (d.status === 'done') await this.store.setStatus(t.id, 'done'); // evidence-gated, with Verify/Override prompts
            else await ledger.setStatus(t.id, d.status as Status, 'user');
          }
          this.panel.webview.postMessage({ type: 'saved' });
          this.push(true);
        } catch (e: any) {
          this.panel.webview.postMessage({ type: 'error', message: e instanceof LedgerError ? e.message : `Save failed: ${e?.message ?? e}` });
        }
        break;
      }
      case 'addMemory':
        if (ledger && MEMORY_KINDS.includes(m.kind) && typeof m.text === 'string') {
          await this.store.addMemory(this.id, m.kind, m.text, 'user');
          this.push(true);
        }
        break;
      case 'run':
      case 'runIsolated': {
        if (m.dirty) {
          const ok = await vscode.window.showWarningMessage('You have unsaved changes in this task. Run without saving?', { modal: true }, 'Run anyway');
          if (ok !== 'Run anyway') return;
        }
        const t = this.store.get(this.id);
        if (t) await vscode.commands.executeCommand(m.type === 'run' ? 'agenticPm.runAgent' : 'agenticPm.runAgentIsolated', { kind: 'task', task: t });
        break;
      }
      case 'review': {
        const t = this.store.get(this.id);
        if (t) await vscode.commands.executeCommand('agenticPm.reviewTask', { kind: 'task', task: t });
        break;
      }
    }
  }

  private dispose() {
    TaskFormPanel.open.delete(this.id);
    this.disposables.forEach(d => d.dispose());
  }
}
