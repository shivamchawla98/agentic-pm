// Pure helpers with no `vscode` import, so they can be unit-tested with plain Node.

/** Pulls the first JSON array out of model output that may include prose or code fences. */
export function extractJsonArray(text: string): unknown[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) throw new Error('No JSON array found in model output');
  const parsed = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(parsed)) throw new Error('Model output was not a JSON array');
  return parsed;
}

export interface PlannedTask {
  key: string;
  title: string;
  description?: string;
  priority: 'high' | 'medium' | 'low';
  acceptanceCriteria: string[];
  dependsOnKeys: string[];
}

/** Normalizes model output. Keys default to t1..tN; dependencies on unknown keys are dropped. */
export function toPlannedTasks(items: unknown[]): PlannedTask[] {
  const valid = items.filter((x: any) => x && typeof x.title === 'string' && x.title.trim()) as any[];
  const out = valid.map((x, i) => ({
    key: typeof x.key === 'string' && x.key.trim() ? x.key.trim() : `t${i + 1}`,
    title: x.title.trim(),
    description: typeof x.description === 'string' ? x.description.trim() : undefined,
    priority: (['high', 'medium', 'low'].includes(x.priority) ? x.priority : 'medium') as PlannedTask['priority'],
    acceptanceCriteria: Array.isArray(x.acceptanceCriteria)
      ? x.acceptanceCriteria.filter((c: unknown) => typeof c === 'string' && c.trim()).map((c: string) => c.trim()) : [],
    dependsOnKeys: (Array.isArray(x.dependsOn) ? x.dependsOn.filter((d: unknown) => typeof d === 'string') : []) as string[],
  }));
  const keys = new Set(out.map(p => p.key));
  for (const p of out) p.dependsOnKeys = p.dependsOnKeys.filter(k => keys.has(k) && k !== p.key);
  return out;
}

export interface TodoHit { line: number; tag: 'TODO' | 'FIXME'; text: string; }

const TODO_RE = /(?:\/\/|#|\/\*|<!--|--|;)\s*(TODO|FIXME)\b[:\s(]*(?:[^)]*\)\s*:?\s*)?(.*?)\s*(?:\*\/|-->)?\s*$/;

/** Finds TODO/FIXME comments. `line` is 1-based. */
export function findTodos(source: string): TodoHit[] {
  const hits: TodoHit[] = [];
  source.split(/\r?\n/).forEach((lineText, i) => {
    const m = TODO_RE.exec(lineText);
    if (m && m[2]) hits.push({ line: i + 1, tag: m[1] as 'TODO' | 'FIXME', text: m[2] });
  });
  return hits;
}

export function slugify(s: string, max = 40): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'task';
}
