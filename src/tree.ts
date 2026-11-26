import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task, COLUMNS, STATUS_LABEL, STATUS_ICON, PRIORITY_RANK } from './schema';
import { blockers } from './graph';

type Column = typeof COLUMNS[number];
type Node = { kind: 'group'; column: Column } | { kind: 'task'; task: Task };

const PRIORITY_MARK = { high: '‼ ', medium: '', low: '↓ ' };
const DRAG_MIME = 'application/vnd.code.tree.agenticpm.tasks';

export class TaskTreeProvider implements vscode.TreeDataProvider<Node>, vscode.TreeDragAndDropController<Node> {
  readonly onDidChangeTreeData: vscode.Event<void>;
  readonly dragMimeTypes = [DRAG_MIME];
  readonly dropMimeTypes = [DRAG_MIME];
  constructor(private store: TaskStore) { this.onDidChangeTreeData = store.onDidChange; }

  // Drag tasks onto a column group, or onto another task to join its column.
  handleDrag(source: readonly Node[], data: vscode.DataTransfer): void {
    const ids = source.filter(n => n.kind === 'task').map(n => (n as { task: Task }).task.id);
    if (ids.length) data.set(DRAG_MIME, new vscode.DataTransferItem(ids));
  }

  async handleDrop(target: Node | undefined, data: vscode.DataTransfer): Promise<void> {
    if (!target) return;
    const item = data.get(DRAG_MIME);
    const ids: string[] = item ? (typeof item.value === 'string' ? JSON.parse(item.value) : item.value) : [];
    const column = target.kind === 'group' ? target.column : COLUMNS.find(c => c.statuses.includes(target.task.status))!;
    for (const id of ids) {
      const t = this.store.get(id);
      if (t && !column.statuses.includes(t.status)) await this.store.setStatus(id, column.dropStatus);
    }
  }

  getChildren(node?: Node): Node[] {
    // Returning nothing when empty lets VS Code show the welcome view with starter buttons.
    if (!node) return this.store.tasks.length ? COLUMNS.map(column => ({ kind: 'group', column })) : [];
    if (node.kind === 'group') {
      return this.store.tasks
        .filter(t => node.column.statuses.includes(t.status))
        .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.createdAt.localeCompare(b.createdAt))
        .map(task => ({ kind: 'task', task }));
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'group') {
      const count = this.store.tasks.filter(t => node.column.statuses.includes(t.status)).length;
      const item = new vscode.TreeItem(
        `${node.column.label} (${count})`,
        node.column.id === 'done' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = `group-${node.column.id}`;
      item.contextValue = 'group';
      return item;
    }
    const t = node.task;
    const blocking = blockers(t, this.store.tasks);
    const blocked = blocking.length > 0 && !['done', 'cancelled'].includes(t.status);
    const met = t.spec.acceptanceCriteria.filter(c => c.status === 'met').length;
    const item = new vscode.TreeItem(PRIORITY_MARK[t.priority] + t.title);
    item.id = t.id;
    item.iconPath = blocked ? new vscode.ThemeIcon('lock') : new vscode.ThemeIcon(STATUS_ICON[t.status]);
    item.description = [
      blocked ? `blocked by ${blocking.length}` : '',
      t.status === 'needs_input' ? 'needs input' : '',
      t.status === 'failed' || t.status === 'cancelled' ? STATUS_LABEL[t.status].toLowerCase() : '',
      t.spec.acceptanceCriteria.length ? `✓ ${met}/${t.spec.acceptanceCriteria.length}` : '',
      t.source?.type === 'github' ? `#${t.source.number}` : '',
      t.source?.type === 'todo' ? 'TODO' : '',
      t.source?.type === 'external' ? t.source.provider : '',
      t.worktree ? 'isolated' : '',
    ].filter(Boolean).join(' · ');
    item.tooltip = tooltip(t, blocking);
    item.contextValue = `task-${t.status}${t.source?.type === 'github' ? '-gh' : ''}${t.source?.type === 'todo' ? '-todo' : ''}`;
    item.command = { command: 'agenticPm.openTask', title: 'Open Task', arguments: [node] };
    return item;
  }
}

function tooltip(t: Task, blocking: Task[]): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**${t.title}**\n\n`);
  md.appendMarkdown(`${STATUS_LABEL[t.status]} · ${t.priority}${t.owner ? ` · owner ${t.owner}` : ''}${t.executor ? ` · ${t.executor.agent}` : ''}\n\n`);
  if (t.spec.goal) md.appendMarkdown(`Goal: ${t.spec.goal}\n\n`);
  if (t.description) md.appendMarkdown(t.description + '\n\n');
  if (t.spec.acceptanceCriteria.length) {
    md.appendMarkdown(t.spec.acceptanceCriteria.map(c => `- ${c.status === 'met' ? '✅' : c.status === 'unmet' ? '❌' : '⬜'} ${c.text}`).join('\n') + '\n\n');
  }
  if (blocking.length) md.appendMarkdown(`Blocked by: ${blocking.map(b => b.title).join(', ')}\n\n`);
  if (t.memory.length) md.appendMarkdown(`Memory: ${t.memory.length} entr${t.memory.length === 1 ? 'y' : 'ies'}\n\n`);
  if (t.source?.type === 'github') md.appendMarkdown(`GitHub: [#${t.source.number}](${t.source.url})\n\n`);
  if (t.source?.type === 'todo') md.appendMarkdown(`From \`${t.source.file}:${t.source.line}\`\n\n`);
  if (t.source?.type === 'external') md.appendMarkdown(`From ${t.source.provider}${t.source.url ? `: [open](${t.source.url})` : ''}\n\n`);
  if (t.worktree) md.appendMarkdown(`Agent worktree: \`${t.worktree}\`\n\n`);
  const last = t.log.slice(-3);
  if (last.length) md.appendMarkdown('Recent:\n' + last.map(l => `- ${l.text}`).join('\n'));
  return md;
}

export function taskFromArg(arg: unknown): Task | undefined {
  const n = arg as Node | undefined;
  return n && n.kind === 'task' ? n.task : undefined;
}
