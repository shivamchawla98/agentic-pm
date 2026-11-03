import * as vscode from 'vscode';

class TaskProvider implements vscode.TreeDataProvider<string> {
  private tasks: string[] = [];
  private _change = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._change.event;

  add(title: string) { this.tasks.push(title); this._change.fire(); }
  getChildren(): string[] { return this.tasks; }
  getTreeItem(title: string): vscode.TreeItem {
    return new vscode.TreeItem(title);
  }
}

export function activate(context: vscode.ExtensionContext) {
  const provider = new TaskProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('agenticPm.tasks', provider),
    vscode.commands.registerCommand('agenticPm.addTask', async () => {
      const title = await vscode.window.showInputBox({ prompt: 'Task title' });
      if (title) provider.add(title);
    })
  );
}

export function deactivate() {}
