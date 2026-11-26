// Dependency graph helpers (PRD R2). Pure, unit-tested.
import { Task, TERMINAL, PRIORITY_RANK } from './schema';

export function byId(tasks: Task[]): Map<string, Task> {
  return new Map(tasks.map(t => [t.id, t]));
}

/** Dependencies of `task` that are not finished yet. */
export function blockers(task: Task, tasks: Task[]): Task[] {
  const m = byId(tasks);
  return task.dependsOn.map(id => m.get(id)).filter((d): d is Task => !!d && !TERMINAL.includes(d.status));
}

export function isBlocked(task: Task, tasks: Task[]): boolean {
  return blockers(task, tasks).length > 0;
}

/** Ready, unblocked tasks in dispatch order: priority, then oldest first. */
export function readyQueue(tasks: Task[]): Task[] {
  return tasks
    .filter(t => t.status === 'ready' && !isBlocked(t, tasks))
    .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.createdAt.localeCompare(b.createdAt));
}

export function nextReady(tasks: Task[]): Task | undefined {
  return readyQueue(tasks)[0];
}

/** True if making `taskId` depend on `depIds` would create a cycle. */
export function wouldCycle(tasks: Task[], taskId: string, depIds: string[]): boolean {
  const deps = new Map(tasks.map(t => [t.id, t.id === taskId ? depIds : t.dependsOn]));
  const seen = new Set<string>();
  const stack = [...depIds];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === taskId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(deps.get(id) ?? []));
  }
  return false;
}

/** Tasks that list `taskId` as a dependency. */
export function dependents(taskId: string, tasks: Task[]): Task[] {
  return tasks.filter(t => t.dependsOn.includes(taskId));
}
