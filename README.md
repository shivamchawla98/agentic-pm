# Agentic PM

Project management inside the editor, where tasks can be handed to an AI agent (Claude Code).
Tasks live in `.agentic-pm/tasks.json` in your workspace, so humans, the extension, and agents all
read and write the same file.

## Milestone 1 — the work ledger (v0.2)

See [docs/PRD.md](docs/PRD.md) for the product direction.

- **Task schema v2** (`.agentic-pm/tasks.json`, `{ "version": 2, "tasks": [...] }`): status
  `backlog | ready | running | needs_input | review | done | failed | cancelled`, goal, acceptance criteria,
  dependencies, owner vs executor, checks, protected paths, budget, memory, log. v1 files migrate automatically.
- **Dependencies**: blocked tasks show a lock; *Start Next Ready Task* (▷ in the Tasks view) picks the highest-priority
  Ready task whose dependencies are all Done/Cancelled. Cycles are rejected.
- **Task details form**: ✎ on any task — spec, criteria, dependencies, agent/model, budget, checks, protected paths, memory.
- **Board MCP server**: the extension serves MCP on `127.0.0.1` (bearer-token protected) with tools
  `list_tasks`, `get_task`, `next_ready_task`, `update_status`, `report_progress`, `add_memory`, `request_review`,
  `create_subtask`. Agents launched from the board are wired to it automatically; it is also registered with VS Code
  so Copilot/agent mode can use it. Agents **cannot** mark tasks Done — they `request_review`.
- **Task memory**: decisions/constraints/failed approaches are injected into every agent session via a Claude Code
  `SessionStart` hook (startup, resume, and after compaction), and kept current as the task changes.
- **Board columns**: Backlog · Ready · In progress · Review · Done.

Tests: `npm test` (28 unit + MCP-client tests), `npm run test:browser` (board + task form in headless Chromium),
`npm run e2e` (real Claude Code completes a task through MCP; costs ~$0.10).

## Use cases

| # | Use case | How |
|---|----------|-----|
| 1 | **Task board** with status groups (Todo / Doing / Done), priority, description, activity log | Sidebar → Agentic PM. Click a task for all its actions. |
| 2 | **Agent runs a task** | ▶ on a task. Opens a terminal running Claude Code with the task's full context. When it finishes, the agent marks the task done and logs a one-line summary. |
| 3 | **Plan from a goal** | ✨ in the view title. Describe a goal; Claude reads the codebase and proposes 3–8 tasks; untick what you don't want. |
| 4 | **TODO/FIXME comments → tasks** | `…` menu → Import TODO/FIXME. Click a task → *Go to TODO in code*. FIXMEs import as high priority. |
| 5 | **Standup / weekly report** | Report icon in the view title. Claude writes Markdown from tasks + recent git commits, saved to `.agentic-pm/reports/`. |

## Kanban board

Board icon in the Tasks view title (or *Agentic PM: Open Kanban Board*). Drag cards between Todo / Doing / Done;
▶ runs an agent in place, ⑂ runs it in an isolated worktree, ⋯ (or double-click) opens all actions. Live-updates
when agents edit `tasks.json`.

## Parallel isolated agents

*Run Agent in Isolated Worktree* (⑂) or *Run Agents in Parallel* (up to 5) gives each task its own
`git worktree` at `../<repo>-agents/<branch>` on branch `task/<id>-<slug>`. Agents only touch their worktree,
commit on their branch, and update the **main** `tasks.json` by absolute path, so the board stays in sync.

The **Agents (isolated)** view shows each one with commits ahead and uncommitted file count:
- **Review** → full diff (committed + uncommitted) in an editor
- **Merge** → local `git merge --no-ff` after a confirmation (refuses if your working copy has changes; never pushes)
- **Remove** → `git worktree remove` (blocked if it has uncommitted work; branch is kept)
- **Open in new window** → inspect or continue the agent's work by hand

## Integrations

- **GitHub Issues** (via `gh`): import open issues as tasks (bug/urgent labels → high priority).
  When a GitHub task reaches *done* (by you or by an agent), you're asked before the issue is closed — never automatic.
- **Linear / Asana / Notion**: *Connect Project Tool* → paste an API token → pick a team (Linear), project (Asana) or
  database (Notion). *Import from Connected Project Tools* pulls open items. When an imported task is done you're asked
  before it's marked done in the tool.
  - Tokens are stored in VS Code SecretStorage (OS keychain), never in settings or files.
  - Linear: *Settings → Security & access → Personal API keys*. Done = first "completed" workflow state.
  - Asana: *My settings → Apps → Developer console → Personal access token*. Done = `completed: true`.
  - Notion: create an internal integration at notion.so/my-integrations and **share the database with it**.
    Done = a Status/Select option named Done/Complete/Shipped…, or else the first checkbox property.
- **Git branches**: *Start Task on Git Branch* creates/switches to `task/<id>-<slug>` and moves the task to Doing.
- **Status bar**: live `N doing · M todo` count.

## Requirements

- `claude` CLI (Claude Code) — used headless for planning/reports and interactively for agent runs.
- `gh` CLI, logged in — only for GitHub features.

## Settings

- `agenticPm.model` — model alias for Claude calls (default `sonnet`). Planning/report calls cost roughly $0.10–0.20 each on sonnet; `haiku` is cheaper.
- `agenticPm.claudePath` — override the `claude` binary location.

## Develop

```bash
npm install
npm test          # compiles + unit tests for parsing helpers
# F5 in VS Code, or run inside the fork:
~/code/vscode/scripts/code.sh --extensionDevelopmentPath="$PWD" ~/code/agentic-pm-playground
```

## Layout

`src/types.ts` model · `store.ts` JSON persistence + change/complete events · `tree.ts` sidebar ·
`board.ts` Kanban webview · `agent.ts` · `worktrees.ts` isolated agents + Agents view · `plan.ts` · `todos.ts` ·
`report.ts` · `github.ts` · `integrations.ts` Linear/Asana/Notion clients · `git.ts` · `proc.ts` CLI runner ·
`util.ts`, `mappers.ts` pure helpers (unit-tested).
