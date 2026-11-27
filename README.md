# Agentic PM

Project management inside the editor, where tasks can be handed to an AI agent (Claude Code, Codex, or any ACP agent).
Tasks live in `.agentic-pm/tasks.json` in your workspace, so humans, the extension, and agents all
read and write the same file.

## Milestone 4 — sync (v0.5)

- **Two-way sync with GitHub and Linear** (**Sync with Trackers**, the ⟳ button in the Tasks view, or per task).
  For every task linked to an issue (imported from it, or a sub-task created through sync):
  - *pulled*: title and assignee changes from the tracker (the tracker wins for these);
  - *pushed*: sub-tasks as sub-issues, status (Linear: In Progress / In Review / Done / Canceled; GitHub: closed as
    completed or not planned), the PR link, and a report at review and at done with acceptance criteria and evidence,
    check results, the protected-files result and cost per run. Each is written once;
  - *conflicts* (a field changed on both sides, or the issue closed in the tracker while the task is open here) are
    logged and shown, never overwritten. **Resolve Sync Conflicts** keeps either side.
  Every outward write is listed and confirmed first. `agenticPm.autoSync` (`{"github": true}`) skips the prompt per
  tracker. Reaching Review or Done offers a sync for that task. GitHub uses your `gh` login; Linear uses the key
  saved by **Connect Project Tool**.
- **Pull requests with evidence** (**Create Pull Request**). Pushes the task branch after a confirmation and opens a
  PR whose body has the spec, criteria evidence, checks, protected-files result and cost, plus `Closes #n` (GitHub)
  or `Fixes ENG-n` (Linear). The PR is linked on the issue at the next sync.
- **Spec imports** (**Import Spec Tasks**). Kiro (`.kiro/specs/*/tasks.md`), GitHub Spec Kit (`specs/*/tasks.md`) and
  Task Master (`.taskmaster/tasks/tasks.json`). Each keeps its id (`2.1`, `T004`, `3.2`) and a link to its line.
  Dependencies come across: Kiro's order and parent/child items, Spec Kit's sequence and `[P]` parallel groups,
  Task Master's dependencies and subtasks. Design or plan files are linked. Re-importing adds only new tasks.

## Milestone 3 — any agent, any environment (v0.4)

- **Agents.** Tasks run on Claude Code, Codex, or any [Agent Client Protocol](https://agentclientprotocol.com) agent
  (`agenticPm.acpCommand`/`acpArgs`, e.g. Gemini CLI or `claude-agent-acp`). Per-task choice in the task form
  (Agent), default in `agenticPm.defaultAgent`, one-off with **Run Agent With…**. All three report through the
  board's MCP server; their output is mapped into one event model that drives status, run records and cost.
- **Terminal or headless** (`agenticPm.agentMode`). Terminal = the interactive CLI. Headless = the extension runs
  the agent (`claude -p --output-format stream-json`, `codex exec --json`, ACP) and shows its events in a read-only
  terminal; **Stop Running Agent** ends it (recorded as stopped, not failed). ACP agents always run headless; their
  permission requests appear as notifications. Request changes resumes the same agent's session (Claude, Codex).
- **Per-task environment.** Each task gets a port block (`PORT`, `PORT_1`…; `agenticPm.portBase`/`portsPerTask`),
  `COMPOSE_PROJECT_NAME` and `APM_DB_NAME`, written to `.env.agentic` (kept out of git and diffs) and passed to the
  agent, its checks and `.agentic-pm/setup.sh` (run once per worktree before the agent; failure blocks the start).
  `.agentic-pm/env.template` adds project variables (`DATABASE_URL=postgres://localhost/${APM_DB_NAME}`).
  `.agentic-pm/teardown.sh` runs, and the ports are freed, when the task is done or its worktree is removed.
- **Cost.** Per run and per task, on board cards, in the review view and in a status-bar gauge (today / 7 days, plus
  Claude plan usage when Claude reports it). Sources: the agent's own total (Claude, ACP), Claude Code telemetry
  sent to this window for live cost of terminal runs (`agenticPm.telemetry`), or tokens × `agenticPm.prices`
  (shown with `~`). Codex reports tokens only, so its cost is shown only if you set a price.
- **Budgets.** `budget.maxUsd` is per task across runs: passed to Claude headless as `--max-budget-usd`, enforced by
  the extension for other headless runs (stopped at the limit), and a "Stop agent" prompt for terminal runs.

Tested with real agents (`e2e/adapters.e2e.js`): Claude and `claude-agent-acp` each fixed the same task in parallel
worktrees, reported via MCP, and both tasks' servers ran at the same time on their own ports during Verify.

## Milestone 2 — evidence (v0.3)

- **Evidence-gated Done**: a task with checks, protected paths or acceptance criteria can only reach Done when
  the latest *Verify* passed every check, changed no protected file, still matches the working tree, and every
  criterion is satisfied (agent evidence, passing checks, or a reviewer's confirmation, per criterion). Otherwise every
  route to Done (drag, menus, form, merge) explains what's missing and offers *Verify now*, *Open review*, or
  *Override…* with a required reason that is logged on the task. Tasks with none of these move to Done freely.
- **Verify**: runs `checks[]` (with `CI=true`) in the task's worktree or folder, lists files changed since the run's
  base commit (committed, uncommitted, untracked), flags any under `protectedPaths[]`, and fingerprints the tree so
  later edits make the result stale. Runs automatically when a task enters Review (`agenticPm.autoVerify`, trusted
  workspaces only).
- **Protected paths are enforced live**: for Claude runs, a `PreToolUse` hook refuses Edit/Write on protected files and
  on `.agentic-pm/` before the edit happens. Shell edits are caught by Verify's diff check.
- **Review view** (👁 on a card, inline on Review tasks, or click an isolated agent): spec, criteria with agent evidence
  and confirm boxes, the gate, check output, changed files, coloured diff, runs and activity. Actions: **Accept** (merges
  the branch for isolated tasks), **Request changes** (saved to task memory, resumes the agent's Claude session with the
  feedback), **Reject** (recorded as a failed approach; branch kept).
- **Run records**: every launch is a run on the task (agent, model, cwd, base commit, session id, transcript, outcome,
  exit reason, tokens). Per-event detail goes to `.agentic-pm/runs/<task>/<run>.events.jsonl`.
- **Live status from hooks**: permission prompts and idle notifications set *Needs input*, activity sets *Running*
  again, a turn ending without `request_review` sets *Needs input*, and a session ending early sets *Failed*. Only the
  latest run moves a task. Hooks reach the extension through `curl`, with the token in a 0600 header file, and do nothing
  if VS Code is closed. VS Code and OS notifications fire when an agent needs you or a task is ready for review.

Tests: `npm test` (44 unit tests, including real git repos and the exact hook commands over HTTP), `npm run test:browser`
(board, task form, review view), `npm run e2e` (M1, plus M2: a real agent's edit to a protected test is refused,
and Done is refused for failing checks or an edited protected test; about $0.10 each).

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
- Optional: `codex` CLI (logged in), or an ACP agent command.
- `gh` CLI, logged in — only for GitHub features.

## Settings

- `agenticPm.model` — model alias for Claude calls (default `sonnet`). Planning/report calls cost roughly $0.10–0.20 each on sonnet; `haiku` is cheaper.
- `agenticPm.claudePath`, `agenticPm.codexPath`, `agenticPm.acpCommand` — agent binaries.
- `agenticPm.agentMode`, `agenticPm.headlessPermissionMode`, `agenticPm.allowedTools`, `agenticPm.codexSandbox` — how agents run.
- `agenticPm.provisionEnv`, `agenticPm.portBase`, `agenticPm.portsPerTask` — per-task environments.
- `agenticPm.telemetry`, `agenticPm.prices` — cost.

## Develop

```bash
npm install
npm test          # compiles + unit tests for parsing helpers
# F5 in VS Code, or run inside the fork:
~/code/vscode/scripts/code.sh --extensionDevelopmentPath="$PWD" ~/code/agentic-pm-playground
```

## Layout

`schema.ts` task schema v2 · `ledger.ts` single writer of tasks.json · `graph.ts` dependencies · `evidence.ts` Done gate,
Verify, git diff/fingerprint · `hooks.ts` Claude hooks → status/runs/protected paths · `mcpServer.ts` board MCP + hook
endpoint · `context.ts` per-run agent files · `review.ts`/`reviewHtml.ts` review view · `store.ts` VS Code wrapper · `tree.ts` sidebar ·
`board.ts` Kanban webview · `agent.ts` launching · `agents.ts` adapters + event model · `acp.ts` ACP client ·
`runner.ts` headless runs, budgets · `sync.ts` sync planning + evidence summary · `trackers.ts` GitHub/Linear clients ·
`syncEngine.ts` collect/apply · `syncUi.ts` sync, PR and spec-import commands · `specImport.ts` Kiro/Spec Kit/Task Master · `env.ts` per-task environments · `cost.ts` cost/telemetry/quota · `worktrees.ts` isolated agents + Agents view · `plan.ts` · `todos.ts` ·
`report.ts` · `github.ts` · `integrations.ts` Linear/Asana/Notion clients · `git.ts` · `proc.ts` CLI runner ·
`util.ts`, `mappers.ts` pure helpers (unit-tested).
