import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task, Status, STATUSES, STATUS_LABEL, STATUS_ICON, PRIORITY_RANK } from './types';

type Node = { kind: 'group'; status: Status } | { kind: 'task'; task: Task };

const PRIORITY_MARK = { high: '‼ ', medium: '', low: '↓ ' };

const DRAG_MIME = 'application/vnd.code.tree.agenticpm.tasks';

export class TaskTreeProvider implements vscode.TreeDataProvider<Node>, vscode.TreeDragAndDropController<Node> {
  readonly onDidChangeTreeData: vscode.Event<void>;
  readonly dragMimeTypes = [DRAG_MIME];
  readonly dropMimeTypes = [DRAG_MIME];
  constructor(private store: TaskStore) { this.onDidChangeTreeData = store.onDidChange; }

  // Drag tasks onto a status group (Todo / Doing / Done), or onto another task to join its group.
  handleDrag(source: readonly Node[], data: vscode.DataTransfer): void {
    const ids = source.filter(n => n.kind === 'task').map(n => (n as { task: Task }).task.id);
    if (ids.length) data.set(DRAG_MIME, new vscode.DataTransferItem(ids));
  }

  async handleDrop(target: Node | undefined, data: vscode.DataTransfer): Promise<void> {
    if (!target) return;
    const item = data.get(DRAG_MIME);
    const ids: string[] = item ? (typeof item.value === 'string' ? JSON.parse(item.value) : item.value) : [];
    const status: Status = target.kind === 'group' ? target.status : target.task.status;
    for (const id of ids) await this.store.setStatus(id, status);
  }

  getChildren(node?: Node): Node[] {
    // Returning nothing when empty lets VS Code show the welcome view with starter buttons.
    if (!node) return this.store.tasks.length ? STATUSES.map(status => ({ kind: 'group', status })) : [];
    if (node.kind === 'group') {
      return this.store.tasks
        .filter(t => t.status === node.status)
        .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority])
        .map(task => ({ kind: 'task', task }));
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'group') {
      const count = this.store.tasks.filter(t => t.status === node.status).length;
      const item = new vscode.TreeItem(
        `${STATUS_LABEL[node.status]} (${count})`,
        node.status === 'done' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = `group-${node.status}`;
      item.contextValue = 'group';
      return item;
    }
    const t = node.task;
    const item = new vscode.TreeItem(PRIORITY_MARK[t.priority] + t.title);
    item.id = t.id;
    item.iconPath = new vscode.ThemeIcon(STATUS_ICON[t.status]);
    item.description = [
      t.source?.type === 'github' ? `#${t.source.number}` : '',
      t.source?.type === 'todo' ? 'TODO' : '',
      t.source?.type === 'external' ? t.source.provider : '',
      t.worktree ? 'isolated' : '',
      t.branch ? `⎇ ${t.branch}` : '',
    ].filter(Boolean).join(' · ');
    item.tooltip = tooltip(t);
    item.contextValue = `task-${t.status}${t.source?.type === 'github' ? '-gh' : ''}${t.source?.type === 'todo' ? '-todo' : ''}`;
    item.command = { command: 'agenticPm.openTask', title: 'Open Task', arguments: [node] };
    return item;
  }
}

function tooltip(t: Task): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**${t.title}**\n\n`);
  md.appendMarkdown(`Status: ${t.status} · Priority: ${t.priority}\n\n`);
  if (t.description) md.appendMarkdown(t.description + '\n\n');
  if (t.source?.type === 'github') md.appendMarkdown(`GitHub: [#${t.source.number}](${t.source.url})\n\n`);
  if (t.source?.type === 'todo') md.appendMarkdown(`From \`${t.source.file}:${t.source.line}\`\n\n`);
  if (t.source?.type === 'external') md.appendMarkdown(`From ${t.source.provider}${t.source.url ? `: [open](${t.source.url})` : ''}\n\n`);
  if (t.worktree) md.appendMarkdown(`Agent worktree: \`${t.worktree}\`\n\n`);
  const last = t.log?.slice(-3) ?? [];
  if (last.length) md.appendMarkdown('Recent:\n' + last.map(l => `- ${l.text}`).join('\n'));
  return md;
}

export function taskFromArg(arg: unknown): Task | undefined {
  const n = arg as Node | undefined;
  return n && n.kind === 'task' ? n.task : undefined;
}
