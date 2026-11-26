import * as vscode from 'vscode';
import { Task, Status, Priority, TaskSource } from './types';

export function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export class TaskStore {
  private _change = new vscode.EventEmitter<void>();
  readonly onDidChange = this._change.event;
  /** Fires when a task moves into "done", whether from the UI or an agent editing the file. */
  private _complete = new vscode.EventEmitter<Task>();
  readonly onDidComplete = this._complete.event;
  tasks: Task[] = [];
  private loadedOnce = false;

  get root(): vscode.Uri | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  private get file(): vscode.Uri | undefined {
    return this.root && vscode.Uri.joinPath(this.root, '.agentic-pm', 'tasks.json');
  }

  async load() {
    const f = this.file;
    if (!f) { this.tasks = []; this._change.fire(); return; }
    const before = new Map(this.tasks.map(t => [t.id, t.status]));
    try {
      const raw = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(f)).toString('utf8'));
      this.tasks = (Array.isArray(raw) ? raw : []).map(normalize);
    } catch {
      // Keep current tasks if the file is mid-write or briefly invalid JSON.
      if (!this.loadedOnce) this.tasks = [];
      return;
    }
    const first = !this.loadedOnce;
    this.loadedOnce = true;
    this._change.fire();
    if (!first) {
      for (const t of this.tasks) {
        const prev = before.get(t.id);
        if (t.status === 'done' && prev && prev !== 'done') this._complete.fire(t);
      }
    }
  }

  async save() {
    const f = this.file;
    if (!f) { vscode.window.showWarningMessage('Agentic PM: open a folder to save tasks.'); return; }
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(f, '..'));
    await vscode.workspace.fs.writeFile(f, Buffer.from(JSON.stringify(this.tasks, null, 2) + '\n'));
    this._change.fire();
  }

  get(id: string) { return this.tasks.find(t => t.id === id); }

  async add(fields: { title: string; description?: string; priority?: Priority; source?: TaskSource }): Promise<Task> {
    const task: Task = {
      id: newId(),
      title: fields.title,
      description: fields.description,
      status: 'todo',
      priority: fields.priority ?? 'medium',
      createdAt: new Date().toISOString(),
      source: fields.source ?? { type: 'manual' },
      log: [],
    };
    this.tasks.push(task);
    await this.save();
    return task;
  }

  async addMany(items: Parameters<TaskStore['add']>[0][]) {
    for (const f of items) {
      this.tasks.push({
        id: newId(), title: f.title, description: f.description, status: 'todo',
        priority: f.priority ?? 'medium', createdAt: new Date().toISOString(),
        source: f.source ?? { type: 'manual' }, log: [],
      });
    }
    await this.save();
  }

  async update(id: string, patch: Partial<Task>) {
    const t = this.get(id);
    if (!t) return;
    Object.assign(t, patch);
    await this.save();
  }

  async setStatus(id: string, status: Status) {
    const t = this.get(id);
    if (!t || t.status === status) return;
    t.status = status;
    (t.log ??= []).push({ at: new Date().toISOString(), text: `Status → ${status}` });
    await this.save();
    if (status === 'done') this._complete.fire(t);
  }

  async remove(id: string) {
    this.tasks = this.tasks.filter(t => t.id !== id);
    await this.save();
  }
}

/** Accepts tasks written by older versions or by an agent editing the file by hand. */
export function normalize(raw: any): Task {
  const status: Status = ['todo', 'doing', 'done'].includes(raw?.status) ? raw.status : 'todo';
  const priority: Priority = ['high', 'medium', 'low'].includes(raw?.priority) ? raw.priority : 'medium';
  return {
    id: String(raw?.id ?? newId()),
    title: String(raw?.title ?? 'Untitled'),
    description: raw?.description ? String(raw.description) : undefined,
    status,
    priority,
    createdAt: raw?.createdAt ?? new Date().toISOString(),
    branch: raw?.branch,
    worktree: raw?.worktree,
    source: raw?.source ?? { type: 'manual' },
    log: Array.isArray(raw?.log) ? raw.log : [],
  };
}
