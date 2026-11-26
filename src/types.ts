export type Status = 'todo' | 'doing' | 'done';
export type Priority = 'high' | 'medium' | 'low';

export type TaskSource =
  | { type: 'manual' }
  | { type: 'plan'; goal: string }
  | { type: 'todo'; file: string; line: number }
  | { type: 'github'; number: number; url: string }
  | { type: 'external'; provider: Provider; id: string; url?: string };

export type Provider = 'linear' | 'asana' | 'notion';

export interface LogEntry { at: string; text: string; }

export interface Task {
  id: string;
  title: string;
  description?: string;
  status: Status;
  priority: Priority;
  createdAt: string;
  branch?: string;
  /** Absolute path of an isolated git worktree an agent is working in. */
  worktree?: string;
  source?: TaskSource;
  log?: LogEntry[];
}

export const STATUSES: Status[] = ['todo', 'doing', 'done'];
export const STATUS_LABEL: Record<Status, string> = { todo: 'Todo', doing: 'Doing', done: 'Done' };
export const STATUS_ICON: Record<Status, string> = { todo: 'circle-outline', doing: 'sync', done: 'pass-filled' };
export const NEXT_STATUS: Record<Status, Status> = { todo: 'doing', doing: 'done', done: 'todo' };
export const PRIORITY_RANK: Record<Priority, number> = { high: 0, medium: 1, low: 2 };
