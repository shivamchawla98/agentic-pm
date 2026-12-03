// Per-run agent files (PRD R18 memory injection, R19 MCP wiring). Pure Node, unit-tested.
import * as fs from 'fs';
import * as path from 'path';
import { Task, STATUS_LABEL } from './schema';
import { byId } from './graph';
import { hookSettings, shq } from './hooks';
import { MCP_NAME, claudeArgs } from './agents';
export { shq, MCP_NAME };

/** Markdown an agent receives at session start, resume and after compaction. */
export function renderTaskContext(task: Task, tasks: Task[]): string {
  const m = byId(tasks);
  const L: string[] = [];
  L.push(`# Agentic PM task ${task.id}: ${task.title}`, '');
  L.push(`Status: ${STATUS_LABEL[task.status]} · Priority: ${task.priority}${task.owner ? ` · Owner: ${task.owner}` : ''}`, '');
  if (task.spec.goal) L.push('## Goal', task.spec.goal, '');
  if (task.description) L.push('## Description', task.description, '');
  if (task.spec.acceptanceCriteria.length) {
    L.push('## Acceptance criteria (all must be met)');
    for (const c of task.spec.acceptanceCriteria) L.push(`- [${c.status === 'met' ? 'x' : ' '}] (${c.id}) ${c.text}`);
    L.push('');
  }
  if (task.spec.design) L.push('## Design notes', task.spec.design, '');
  if (task.dependsOn.length) {
    L.push('## Depends on');
    for (const id of task.dependsOn) {
      const d = m.get(id);
      L.push(`- ${id}: ${d ? `${d.title} (${STATUS_LABEL[d.status]})` : 'missing'}`);
    }
    L.push('');
  }
  if (task.checks.length) L.push('## Checks that must pass', ...task.checks.map(c => `- \`${c}\``), '');
  if (task.protectedPaths.length) L.push('## Do NOT modify', ...task.protectedPaths.map(p => `- \`${p}\``), '');
  if (task.memory.length) {
    L.push('## Task memory (decisions, constraints, failed approaches — respect these)');
    for (const e of task.memory) L.push(`- [${e.kind}] ${e.text} _(${e.author}, ${e.at.slice(0, 10)})_`);
    L.push('');
  }
  L.push(
    '## How to report (use the agentic-pm MCP tools, never edit .agentic-pm/tasks.json)',
    `- \`get_task\` with id "${task.id}" to re-read this task at any time.`,
    '- `report_progress` for short progress notes.',
    '- `add_memory` whenever you make a decision, discover a constraint, or abandon an approach (kind: decision | constraint | failed-approach | note).',
    '- `create_subtask` if the work should be split.',
    '- `update_status` with "needs_input" if you are blocked on the human.',
    '- When finished, call `request_review` with a summary of what changed and how each acceptance criterion is met. You cannot mark the task done; a human does that after review.',
  );
  return L.join('\n') + '\n';
}

export function buildPrompt(task: Task): string {
  return [
    `Work on Agentic PM task ${task.id}: ${task.title}.`,
    'Your full task context (goal, acceptance criteria, memory, reporting rules) has been loaded into this session.',
    `Start by calling the agentic-pm MCP tool get_task with id "${task.id}", then do the work.`,
    'Report progress, decisions and completion only through the agentic-pm MCP tools.',
  ].join(' ');
}

export interface AgentFiles { dir: string; contextFile: string; mcpConfigFile: string; settingsFile: string; headersFile: string; }

/**
 * Writes the files a Claude Code run needs into `<root>/.agentic-pm/runs/<taskId>/`:
 * - context.md: task context, also emitted by a SessionStart hook so it survives compaction/resume
 * - mcp.json: points the agent at the extension's MCP server (with a bearer token)
 * - auth.headers: the same token for hook callbacks (read by curl from a 0600 file)
 * - settings.json: the hooks. With a `runId`, every lifecycle hook reports to the extension (PRD R16) and
 *   edits to protected paths are refused before they happen (PRD R10).
 */
export function writeAgentFiles(root: string, task: Task, tasks: Task[], mcp: { url: string; token: string }, runId?: string): AgentFiles {
  const base = path.join(root, '.agentic-pm');
  ensureGitignore(base);
  const dir = path.join(base, 'runs', task.id);
  fs.mkdirSync(dir, { recursive: true });
  const contextFile = path.join(dir, 'context.md');
  const mcpConfigFile = path.join(dir, 'mcp.json');
  const settingsFile = path.join(dir, 'settings.json');
  const headersFile = path.join(dir, 'auth.headers');
  fs.writeFileSync(contextFile, renderTaskContext(task, tasks));
  writePrivate(mcpConfigFile, JSON.stringify({
    mcpServers: { [MCP_NAME]: { type: 'http', url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } } },
  }, null, 2));
  writePrivate(headersFile, `Authorization: Bearer ${mcp.token}\n`);
  const hooks = runId
    ? hookSettings({ hookUrl: mcp.url.replace(/\/mcp$/, '/hook'), headersFile, contextFile, taskId: task.id, runId })
    : { SessionStart: [{ hooks: [{ type: 'command', command: `cat ${shq(contextFile)}` }] }] };
  fs.writeFileSync(settingsFile, JSON.stringify({ hooks }, null, 2));
  return { dir, contextFile, mcpConfigFile, settingsFile, headersFile };
}

/** Creates or replaces a file readable only by the user (mode applies even if the file existed). */
function writePrivate(file: string, text: string) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** Run files hold a session token and transcripts; keep them out of git by default. */
export function ensureGitignore(base: string) {
  fs.mkdirSync(base, { recursive: true });
  const gi = path.join(base, '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, 'runs/\n*.tmp\n');
}


/**
 * Command line for an interactive Claude Code run on a task. With `resume`, continues that session
 * (used for "Request changes") and `prompt` replaces the default task prompt.
 */
export function claudeCommand(bin: string, model: string, files: AgentFiles, task: Task, extra?: string, opts: { resume?: string; prompt?: string } = {}): string {
  return [bin, ...claudeArgs({
    model, mcpConfigFile: files.mcpConfigFile, settingsFile: files.settingsFile, resume: opts.resume,
    prompt: (opts.prompt ?? buildPrompt(task)) + (extra ? ' ' + extra : ''),
  })].map(shq).join(' ');
}

/**
 * Prompt for agents without a SessionStart hook (Codex, ACP): the task context is part of the prompt itself,
 * followed by the instruction (or review feedback) and any extra rules.
 */
export function contextualPrompt(task: Task, tasks: Task[], instruction: string, extra?: string): string {
  return [renderTaskContext(task, tasks).trim(), '---', instruction + (extra ? ' ' + extra : '')].join('\n\n');
}

export function feedbackPrompt(task: Task, feedback: string): string {
  return [
    `Review feedback on Agentic PM task ${task.id} (${task.title}):`,
    feedback.trim(),
    'Address this feedback, then call request_review again with an updated summary and per-criterion evidence.',
  ].join('\n\n');
}

/** Rewrites context.md for a task that has a run directory, so hooks inject current memory/spec. */
export function refreshContextFile(root: string, task: Task, tasks: Task[]): boolean {
  const file = path.join(root, '.agentic-pm', 'runs', task.id, 'context.md');
  if (!fs.existsSync(path.dirname(file))) return false;
  const next = renderTaskContext(task, tasks);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === next) return false;
  fs.writeFileSync(file, next);
  return true;
}

/** Told to every agent working in an isolated worktree. */
export function worktreeInstructions(branch: string): string {
  return `You are in an isolated git worktree on branch ${branch}; only change files inside it. ` +
    'Before calling request_review, commit your work on this branch (git add -A && git commit); if your sandbox blocks git, ' +
    'leave the changes in place and say so, they are committed for you at merge. Do not merge or push.';
}
