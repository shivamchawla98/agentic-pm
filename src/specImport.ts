// Import tasks from spec-driven tools (PRD R3): Kiro (.kiro/specs/<name>/tasks.md), GitHub Spec Kit
// (specs/<feature>/tasks.md) and Task Master (.taskmaster/tasks/tasks.json). Pure parsers, unit-tested.
// Our own parsers: no Task Master code is bundled (its license has a Commons Clause).
import * as fs from 'fs';
import * as path from 'path';
import { Priority, SpecFormat, Status } from './schema';
import { Ledger } from './ledger';

export interface SpecTask {
  /** The tool's own id, kept in task.source.ref ("2.1", "T004", "3.2"). */
  ref: string;
  title: string;
  description?: string;
  status: Status;
  priority: Priority;
  dependsOn: string[];
  labels: string[];
  criteria: string[];
  line?: number;
}

export interface SpecFile { format: SpecFormat; file: string; name: string; }

/** Where each tool keeps its task files, relative to the workspace root. */
export const SPEC_GLOBS: { format: SpecFormat; glob: string }[] = [
  { format: 'kiro', glob: '.kiro/specs/*/tasks.md' },
  { format: 'speckit', glob: 'specs/*/tasks.md' },
  { format: 'taskmaster', glob: '.taskmaster/tasks/tasks.json' },
  { format: 'taskmaster', glob: 'tasks/tasks.json' },
];

/** Spec Kit files also live under specs/; tell them apart by their "T001" task ids. */
export function detectMarkdownFormat(text: string): SpecFormat {
  return /^\s*- \[[ xX]\]\s+T\d{3,}\b/m.test(text) ? 'speckit' : 'kiro';
}

export function parseSpec(format: SpecFormat, text: string): SpecTask[] {
  return format === 'kiro' ? parseKiro(text) : format === 'speckit' ? parseSpecKit(text) : parseTaskMaster(text);
}

// ---------- Kiro ----------
// - [ ] 2. Implement data models
//   - [ ] 2.1 Create the Task model
//     - Detail bullet
//     - _Requirements: 2.1, 3.3_
// A parent item depends on its numbered children (it is done when they are).
const KIRO_ITEM = /^(\s*)- \[([ xX-])\]\s*(\d+(?:\.\d+)*)\.?\s+(.+?)\s*$/;

export function parseKiro(text: string): SpecTask[] {
  const out: SpecTask[] = [];
  let cur: SpecTask | undefined;
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const m = KIRO_ITEM.exec(line);
    if (m) {
      const [, , box, ref, title] = m;
      cur = { ref, title: title.replace(/\*\*/g, ''), status: box.toLowerCase() === 'x' ? 'done' : 'ready', priority: 'medium', dependsOn: [], labels: [], criteria: [], line: i + 1 };
      out.push(cur);
      return;
    }
    const b = /^\s+[-*]\s+(.+)$/.exec(line);
    if (cur && b) {
      const req = /^_?Requirements?:\s*(.+?)_?$/i.exec(b[1].trim());
      if (req) cur.labels.push(...req[1].split(/[,\s]+/).filter(Boolean).map(r => `req ${r}`));
      else cur.description = (cur.description ? cur.description + '\n' : '') + '- ' + b[1].trim();
    } else if (line.trim() && !/^\s/.test(line)) cur = undefined;
  });
  const refs = new Set(out.map(t => t.ref));
  for (const t of out) {
    const children = out.filter(c => c.ref.startsWith(t.ref + '.') && c.ref.split('.').length === t.ref.split('.').length + 1);
    t.dependsOn = children.map(c => c.ref);
  }
  // Top-level items run in order: each waits for the previous one.
  const top = out.filter(t => !t.ref.includes('.'));
  top.forEach((t, i) => { if (i > 0 && refs.has(top[i - 1].ref)) t.dependsOn.push(top[i - 1].ref); });
  // A child waits for the previous top-level item too, via its parent's predecessor.
  for (const t of out.filter(x => x.ref.includes('.'))) {
    const parent = top.findIndex(p => p.ref === t.ref.split('.')[0]);
    if (parent > 0) t.dependsOn.push(top[parent - 1].ref);
  }
  return out;
}

// ---------- GitHub Spec Kit ----------
// ## Phase 3: User Story 1 - Sign up (Priority: P1) 🎯 MVP
// ### Tests for User Story 1          (a section inside the phase)
// - [ ] T010 [P] [US1] Contract test POST /api/users in tests/contract/test_users.py
// - [ ] T014 [US1] Implement UserService in src/services/user.py (depends on T012, T013)
// Order follows the Spec Kit template: phases run in order, except that each user-story phase depends only
// on the phases before the first story (Setup, Foundational), so stories can run in parallel; a later
// non-story phase (Polish) waits for every story. Inside a phase, tasks run in file order and consecutive
// [P] tasks may run in parallel: a [P] task waits for the last sequential task, a sequential task waits for
// that one and every [P] task since. "(depends on T…)" adds explicit dependencies.
const DEPENDS_ON = /\s*\((?:depends on|after|requires)\s+(T\d+(?:\s*(?:,|and|&)\s*T\d+)*)\)/i;

/** "Phase 3: User Story 1 - Sign up (Priority: P1) 🎯 MVP" → "User Story 1 - Sign up". */
function phaseLabel(heading: string): string {
  const l = heading.replace(/^Phase\s+\w+\s*[:.-]\s*/i, '').replace(/\([^)]*\)/g, '').replace(/\bMVP\b/g, '')
    .replace(/[^\p{L}\p{N})\]]+$/u, '').replace(/\s+/g, ' ').trim();
  return l.length > 40 ? l.slice(0, 40).replace(/\s+\S*$/, '') + '…' : l;
}

/** Long task lines become a short title; the full text is kept as the description. */
function shortTitle(text: string): { title: string; description?: string } {
  if (text.length <= 100) return { title: text };
  const cut = text.slice(0, 90).replace(/\s+\S*$/, '').replace(/[\s,;:(-]+$/, '');
  return { title: cut + '…', description: text };
}

export function parseSpecKit(text: string): SpecTask[] {
  const out: SpecTask[] = [];
  let label = '';
  let priority: Priority = 'medium';
  let story = false;
  let entry: string[] = [];           // what the current phase's first tasks wait for
  let barrier: string | undefined;
  let group: string[] = [];
  let mainTail: string[] = [];        // end of the last non-story phase
  let storyTails: string[] = [];      // ends of the story phases since then
  let inPhase = false;
  const tail = () => (barrier ? [barrier, ...group] : group.length ? group : entry);
  const closePhase = () => {
    if (!inPhase) return;
    if (story) storyTails.push(...tail());
    else { mainTail = tail(); storyTails = []; }
  };
  text.split('\n').forEach((line, i) => {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      closePhase();
      inPhase = true;
      story = /\bUser Story\b|\bUS\d+\b/i.test(h[1]);
      label = phaseLabel(h[1]);
      const p = /\(Priority:\s*P(\d)\)/i.exec(h[1]);
      priority = p ? (p[1] === '1' ? 'high' : p[1] === '2' ? 'medium' : 'low') : 'medium';
      entry = story ? mainTail : storyTails.length ? [...new Set(storyTails)] : mainTail;
      barrier = undefined; group = [];
      return;
    }
    const m = /^\s*- \[([ xX])\]\s+(T\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) return;
    if (!inPhase) { inPhase = true; story = false; }
    let rest = m[3];
    const labels: string[] = [];
    let parallel = false;
    for (;;) {
      const tag = /^\[([^\]]+)\]\s*/.exec(rest);
      if (!tag) break;
      if (tag[1] === 'P') parallel = true; else labels.push(tag[1]);
      rest = rest.slice(tag[0].length);
    }
    const explicit: string[] = [];
    const d = DEPENDS_ON.exec(rest);
    if (d) { explicit.push(...d[1].match(/T\d+/g)!); rest = (rest.slice(0, d.index) + rest.slice(d.index + d[0].length)).trim(); }
    if (label) labels.push(label);
    const deps = parallel ? (barrier ? [barrier] : entry) : [...(barrier ? [barrier] : entry), ...group];
    const { title, description } = shortTitle(rest);
    out.push({ ref: m[2], title, description, status: m[1].toLowerCase() === 'x' ? 'done' : 'ready', priority, dependsOn: [...new Set([...deps, ...explicit])], labels, criteria: [], line: i + 1 });
    if (parallel) group.push(m[2]); else { barrier = m[2]; group = []; }
  });
  return out;
}

// ---------- Task Master ----------
// { "master": { "tasks": [ { id, title, description, details, testStrategy, status, dependencies, priority, subtasks } ] } }
// or the legacy { "tasks": [...] }. Subtask refs are "<task>.<sub>"; a task depends on its subtasks.
const TM_STATUS: Record<string, Status> = { done: 'done', completed: 'done', cancelled: 'cancelled', canceled: 'cancelled', deferred: 'backlog' };

export function parseTaskMaster(text: string): SpecTask[] {
  const json = JSON.parse(text);
  const list: any[] = Array.isArray(json?.tasks) ? json.tasks
    : Array.isArray(json?.master?.tasks) ? json.master.tasks
    : (Object.values(json ?? {}).find((v: any) => Array.isArray(v?.tasks)) as any)?.tasks ?? [];
  const out: SpecTask[] = [];
  const prio = (p: unknown): Priority => (p === 'high' || p === 'low' ? p : 'medium');
  for (const t of list) {
    const ref = String(t.id);
    const subs: any[] = Array.isArray(t.subtasks) ? t.subtasks : [];
    out.push({
      ref, title: String(t.title ?? `Task ${ref}`),
      description: [t.description, t.details].filter(Boolean).join('\n\n') || undefined,
      status: TM_STATUS[String(t.status)] ?? 'ready', priority: prio(t.priority),
      dependsOn: [...(t.dependencies ?? []).map(String), ...subs.map(s => `${ref}.${s.id}`)],
      labels: [], criteria: t.testStrategy ? [String(t.testStrategy)] : [],
    });
    for (const s of subs) {
      out.push({
        ref: `${ref}.${s.id}`, title: String(s.title ?? `Subtask ${ref}.${s.id}`),
        description: [s.description, s.details].filter(Boolean).join('\n\n') || undefined,
        status: TM_STATUS[String(s.status)] ?? 'ready', priority: prio(t.priority),
        // Numbers refer to sibling subtasks; "3.1"-style strings and plain task ids are kept as written.
        dependsOn: (s.dependencies ?? []).map((d: unknown) => typeof d === 'number' && subs.some(x => x.id === d) ? `${ref}.${d}` : String(d)),
        labels: [], criteria: s.testStrategy ? [String(s.testStrategy)] : [],
      });
    }
  }
  return out;
}

/** Drops dependencies on refs that are not in the file (e.g. a typo), so the import never fails on them. */
export function knownDeps(tasks: SpecTask[]): SpecTask[] {
  const refs = new Set(tasks.map(t => t.ref));
  return tasks.map(t => ({ ...t, dependsOn: [...new Set(t.dependsOn)].filter(d => refs.has(d) && d !== t.ref) }));
}

/** Idempotent: tasks already imported from the same file and ref are skipped, and dependencies on them reuse their ids. */
export async function importSpecFile(ledger: Ledger, root: string, rel: string, format: SpecFormat) {
  const items = knownDeps(parseSpec(format, fs.readFileSync(path.join(root, rel), 'utf8')));
  const existing = new Map(ledger.tasks.filter(t => t.source.type === 'spec' && t.source.file === rel).map(t => [(t.source as any).ref as string, t.id]));
  const fresh = items.filter(i => !existing.has(i.ref));
  const specDir = path.dirname(rel);
  const design = ['design.md', 'plan.md', 'requirements.md', 'spec.md', 'data-model.md', 'research.md', 'quickstart.md'].map(n => path.join(specDir, n)).filter(p => fs.existsSync(path.join(root, p)));
  const created = await ledger.addMany(fresh.map(i => ({
    key: i.ref,
    dependsOnKeys: i.dependsOn.filter(d => !existing.has(d)),
    dependsOn: i.dependsOn.filter(d => existing.has(d)).map(d => existing.get(d)!),
    title: i.title, description: i.description, status: i.status, priority: i.priority,
    labels: [...new Set([format, ...i.labels])],
    acceptanceCriteria: i.criteria,
    source: { type: 'spec' as const, format, file: rel, ref: i.ref, line: i.line },
  })));
  for (const t of created) if (design.length) await ledger.update(t.id, { spec: { ...t.spec, design: `See ${design.join(', ')}` } });
  return { added: created.length, skipped: items.length - fresh.length };
}
