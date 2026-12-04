import * as vscode from 'vscode';
import * as path from 'path';
import { Ledger, NewTask } from './ledger';
import { Task, Status } from './schema';

/** VS Code wrapper around the Ledger: workspace-relative file, VS Code events, user-facing errors. */
export class TaskStore {
  private _change = new vscode.EventEmitter<void>();
  readonly onDidChange = this._change.event;
  /** Fires when a task moves into Done, from the UI, an agent, or a hand edit of the file. */
  private _complete = new vscode.EventEmitter<Task>();
  readonly onDidComplete = this._complete.event;
  private _status = new vscode.EventEmitter<{ task: Task; from: Status; to: Status }>();
  readonly onDidChangeStatus = this._status.event;

  ledger: Ledger | undefined;
  /**
   * Every human "mark Done" path (drag, menus, form) goes through this, so the evidence gate can explain
   * what's missing and offer Verify / Override instead of a bare error (set by the extension; PRD R10).
   */
  doneGuard: ((task: Task) => Promise<unknown>) | undefined;

  get root(): vscode.Uri | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  get tasksFile(): string | undefined {
    return this.root && path.join(this.root.fsPath, '.agentic-pm', 'tasks.json');
  }

  get tasks(): Task[] { return this.ledger?.tasks ?? []; }

  async load() {
    const file = this.tasksFile;
    if (!file) { this.ledger = undefined; this._change.fire(); return; }
    if (!this.ledger || this.ledger.file !== file) {
      this.ledger = new Ledger(file);
      this.ledger.on('change', () => this._change.fire());
      this.ledger.on('status', (task: Task, from: Status, to: Status) => {
        this._status.fire({ task, from, to });
        if (to === 'done') this._complete.fire(task);
      });
    }
    const migratedFrom = await this.ledger.load();
    if (migratedFrom !== undefined) {
      vscode.window.showInformationMessage(`Proofboard: upgraded tasks.json from v${migratedFrom} to v2.`);
    }
    this._change.fire();
  }

  private need(): Ledger {
    if (!this.ledger) throw new Error('Proofboard: open a folder first.');
    return this.ledger;
  }

  /** Runs a ledger mutation and shows errors (unknown id, cycle, …) instead of throwing into commands. */
  private async safe<T>(fn: (l: Ledger) => Promise<T>): Promise<T | undefined> {
    try { return await fn(this.need()); }
    catch (e: any) { vscode.window.showErrorMessage(e?.message ?? String(e)); return undefined; }
  }

  get(id: string) { return this.ledger?.get(id); }
  add(f: NewTask) { return this.safe(l => l.add(f)); }
  addMany(items: Parameters<Ledger['addMany']>[0]) { return this.safe(l => l.addMany(items)); }
  update(id: string, patch: Parameters<Ledger['update']>[1]) { return this.safe(l => l.update(id, patch)); }
  setStatus(id: string, status: Status, note?: string) {
    const t = this.get(id);
    if (status === 'done' && t && t.status !== 'done' && this.doneGuard) return this.doneGuard(t);
    return this.safe(l => l.setStatus(id, status, 'user', note));
  }
  setDependsOn(id: string, deps: string[]) { return this.safe(l => l.setDependsOn(id, deps)); }
  addMemory(id: string, kind: Parameters<Ledger['addMemory']>[1], text: string, author = 'user') {
    return this.safe(l => l.addMemory(id, kind, text, author));
  }
  addLog(id: string, text: string) { return this.safe(l => l.addLog(id, text)); }
  remove(id: string) { return this.safe(l => l.remove(id)); }
  save() { return this.safe(l => l.save()); }
}
