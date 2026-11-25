# Agentic PM

Project management inside the editor, where tasks can be handed to an AI agent (Claude Code).
Tasks live in `.agentic-pm/tasks.json` in your workspace, so humans, the extension, and agents all
read and write the same file.

## Use cases

| # | Use case | How |
|---|----------|-----|
| 1 | **Task board** with status groups (Todo / Doing / Done), priority, description, activity log | Sidebar → Agentic PM. Click a task for all its actions. |
| 2 | **Agent runs a task** | ▶ on a task. Opens a terminal running Claude Code with the task's full context. When it finishes, the agent marks the task done and logs a one-line summary. |
| 3 | **Plan from a goal** | ✨ in the view title. Describe a goal; Claude reads the codebase and proposes 3–8 tasks; untick what you don't want. |
| 4 | **TODO/FIXME comments → tasks** | `…` menu → Import TODO/FIXME. Click a task → *Go to TODO in code*. FIXMEs import as high priority. |
| 5 | **Standup / weekly report** | Report icon in the view title. Claude writes Markdown from tasks + recent git commits, saved to `.agentic-pm/reports/`. |

## Integrations

- **GitHub Issues** (via `gh`): import open issues as tasks (bug/urgent labels → high priority).
  When a GitHub task reaches *done* (by you or by an agent), you're asked before the issue is closed — never automatic.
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
`agent.ts` · `plan.ts` · `todos.ts` · `report.ts` · `github.ts` · `git.ts` · `proc.ts` CLI runner ·
`util.ts` pure helpers (unit-tested).
