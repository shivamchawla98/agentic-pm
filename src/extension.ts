import * as vscode from 'vscode';

type Status = 'todo' | 'doing' | 'done';
interface Task { id: string; title: string; status: Status; }

const ICONS: Record<Status, string> = { todo: 'circle-outline', doing: 'sync', done: 'pass-filled' };
const NEXT: Record<Status, Status> = { todo: 'doing', doing: 'done', done: 'todo' };

class TaskStore {
  private _change = new vscode.EventEmitter<void>();
  readonly onDidChange = this._change.event;
  tasks: Task[] = [];

  private get file(): vscode.Uri | undefined {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    return root && vscode.Uri.joinPath(root, '.agentic-pm', 'tasks.json');
  }

  async load() {
    const f = this.file;
    if (!f) { this.tasks = []; return this._change.fire(); }
    try {
      const raw = await vscode.workspace.fs.readFile(f);
      this.tasks = JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch { this.tasks = []; }
    this._change.fire();
  }

  async save() {
    const f = this.file;
    if (!f) { vscode.window.showWarningMessage('Open a folder to save tasks.'); return; }
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(f, '..'));
    await vscode.workspace.fs.writeFile(f, Buffer.from(JSON.stringify(this.tasks, null, 2)));
    this._change.fire();
  }

  async add(title: string) {
    this.tasks.push({ id: Date.now().toString(36), title, status: 'todo' });
    await this.save();
  }
  async setStatus(id: string, status: Status) {
    const t = this.tasks.find(t => t.id === id);
    if (t) { t.status = status; await this.save(); }
  }
  async remove(id: string) {
    this.tasks = this.tasks.filter(t => t.id !== id);
    await this.save();
  }
}

class TaskProvider implements vscode.TreeDataProvider<Task> {
  readonly onDidChangeTreeData: vscode.Event<void>;
  constructor(private store: TaskStore) { this.onDidChangeTreeData = store.onDidChange; }
  getChildren(): Task[] { return this.store.tasks; }
  getTreeItem(t: Task): vscode.TreeItem {
    const item = new vscode.TreeItem(t.title);
    item.id = t.id;
    item.description = t.status;
    item.iconPath = new vscode.ThemeIcon(ICONS[t.status]);
    item.contextValue = 'task';
    item.command = { command: 'agenticPm.cycleStatus', title: 'Cycle status', arguments: [t] };
    return item;
  }
}

export function activate(context: vscode.ExtensionContext) {
  const store = new TaskStore();
  store.load();

  const watcher = vscode.workspace.createFileSystemWatcher('**/.agentic-pm/tasks.json');
  watcher.onDidChange(() => store.load());
  watcher.onDidCreate(() => store.load());
  watcher.onDidDelete(() => store.load());

  context.subscriptions.push(
    watcher,
    vscode.window.registerTreeDataProvider('agenticPm.tasks', new TaskProvider(store)),
    vscode.commands.registerCommand('agenticPm.addTask', async () => {
      const title = await vscode.window.showInputBox({ prompt: 'Task title' });
      if (title) await store.add(title);
    }),
    vscode.commands.registerCommand('agenticPm.cycleStatus', (t: Task) => store.setStatus(t.id, NEXT[t.status])),
    vscode.commands.registerCommand('agenticPm.deleteTask', (t: Task) => store.remove(t.id)),
    vscode.commands.registerCommand('agenticPm.runAgent', async (t: Task) => {
      await store.setStatus(t.id, 'doing');
      const term = vscode.window.createTerminal({
        name: `Agent: ${t.title.slice(0, 30)}`,
        cwd: vscode.workspace.workspaceFolders?.[0]?.uri,
      });
      term.show();
      const prompt = `Work on this task from .agentic-pm/tasks.json (id ${t.id}): ${t.title}. When finished, set its status to "done" in that file.`;
      term.sendText(`claude ${JSON.stringify(prompt)}`);
    })
  );
}

export function deactivate() {}
