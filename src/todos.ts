import * as vscode from 'vscode';
import { TaskStore } from './store';
import { Task } from './schema';
import { findTodos } from './util';

const INCLUDE = '**/*.{ts,tsx,js,jsx,mjs,cjs,py,go,rs,java,kt,swift,rb,php,c,h,cpp,hpp,cs,sh,css,scss,html,vue,svelte,sql,yaml,yml}';
const EXCLUDE = '**/{node_modules,out,dist,build,.git,.next,vendor,.venv,venv,__pycache__,coverage}/**';

/** Use case 4: TODO/FIXME comments in code become tasks that link back to the line. */
export async function importTodos(store: TaskStore) {
  const root = store.root;
  if (!root) { vscode.window.showWarningMessage('Agentic PM: open a folder first.'); return; }

  const files = await vscode.workspace.findFiles(INCLUDE, EXCLUDE, 2000);
  const known = new Set(
    store.tasks.filter(t => t.source?.type === 'todo').map(t => `${(t.source as any).file}::${t.title}`),
  );
  const found: { title: string; file: string; line: number; tag: string }[] = [];

  for (const uri of files) {
    let text: string;
    try { text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'); } catch { continue; }
    if (text.length > 1_000_000) continue;
    const rel = vscode.workspace.asRelativePath(uri, false);
    for (const hit of findTodos(text)) {
      if (!known.has(`${rel}::${hit.text}`)) found.push({ title: hit.text, file: rel, line: hit.line, tag: hit.tag });
    }
  }

  if (!found.length) { vscode.window.showInformationMessage('Agentic PM: no new TODO/FIXME comments found.'); return; }

  const picks = await vscode.window.showQuickPick(
    found.map(f => ({ label: f.title, description: `${f.tag} · ${f.file}:${f.line}`, picked: true, f })),
    { canPickMany: true, title: `Import ${found.length} TODO/FIXME comments as tasks` },
  );
  if (!picks?.length) return;

  await store.addMany(picks.map(({ f }) => ({
    title: f.title,
    priority: f.tag === 'FIXME' ? 'high' as const : 'medium' as const,
    source: { type: 'todo' as const, file: f.file, line: f.line },
  })));
  vscode.window.showInformationMessage(`Agentic PM: imported ${picks.length} tasks from code.`);
}

export async function openTodoLocation(store: TaskStore, task: Task) {
  if (task.source?.type !== 'todo' || !store.root) return;
  const uri = vscode.Uri.joinPath(store.root, task.source.file);
  const line = Math.max(0, task.source.line - 1);
  await vscode.window.showTextDocument(uri, { selection: new vscode.Range(line, 0, line, 0) });
}
