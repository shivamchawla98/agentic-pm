# Proofboard

**Tasks any coding agent can pick up, prove finished, and report back.**
A [Vumble](https://vumble.in) product.

A task board inside VS Code, built for handing work to AI coding agents (Claude Code, Codex, or any
[Agent Client Protocol](https://agentclientprotocol.com) agent) and reviewing what comes back. Tasks live in
`.agentic-pm/tasks.json` in your repo, so you, the extension and the agents all work from the same file.

![Proofboard](docs/images/board.png)

- **Hand a task to an agent.** It gets the goal, acceptance criteria and task memory, runs in its own git worktree
  with its own ports, and reports through the board's MCP server. Run several in parallel.
- **"Done" needs evidence.** Checks must pass, protected files must be untouched and every acceptance criterion
  verified before a task can reach Done. Overrides are allowed, with the reason recorded.
- **Review in one place.** Spec, criteria with evidence, check output, diff, runs and cost. Accept merges the
  branch; Request changes resumes the same agent session with your feedback.
- **Cost and budgets** per run and per task, with a hard stop at the budget.
- **Sync with GitHub and Linear**: status, sub-issues, PRs with evidence and done reports, every write confirmed first.
- **Bring your plan**: import Kiro, Spec Kit or Task Master tasks, GitHub/Linear issues or TODO comments, or plan
  tasks from a goal.

> **Status: pre-release (0.x).** Used daily by its author; looking for design partners. macOS and Linux.
> Windows is not supported yet.

## Install

1. Download `proofboard-<version>.vsix` from the latest [release](https://github.com/shivamchawla98/proofboard/releases)
   (or the file you were sent).
2. Install it: **Extensions** view → `…` → **Install from VSIX…**, or

   ```bash
   code --install-extension proofboard-0.6.0.vsix
   ```

3. Reload. The **Get started with Proofboard** walkthrough opens; reopen it any time with **Proofboard: Get Started**.

Needs VS Code 1.101 or later, `git`, and at least one agent CLI, signed in:

| Agent | Install | Notes |
|---|---|---|
| Claude Code | `claude` CLI | Also used for *Plan from goal* and reports. Gets live hooks: protected files are refused before the edit. |
| Codex | `codex` CLI, then `codex login` | Set `agenticPm.codexModel` if your account needs a specific model. |
| Any ACP agent | e.g. Gemini CLI, `claude-agent-acp` | Set `agenticPm.acpCommand` / `agenticPm.acpArgs`. Runs headless. |

Optional: `gh` (signed in) for GitHub issues, sync and pull requests; a Linear personal API key for Linear.

## Your first 5 minutes

Open a git repo you don't mind an agent changing.

1. **Open the board**: *Proofboard: Open Kanban Board*, or the board icon in the **Proofboard** sidebar.
2. **Add a task** (`+ Add task`), small and checkable, e.g. "Fix the off-by-one in `paginate()`".
3. **Make it verifiable**: ✎ on the card. Add one acceptance criterion, a check (`npm test`) and, if you like, a
   protected path (`test/**`) and a budget ($1).
4. **Run it**: ⑂ on the card runs the task's agent (or `agenticPm.defaultAgent`) in an isolated worktree, a folder
   next to your repo at `../<repo>-agents/`. *Run Agent With…* picks another agent. The repo needs at least one commit.
   Keep working; you'll get a notification when it needs you or asks for review.
5. **Review**: 👁 on the card. Verify runs your checks and diffs the branch. **Accept** merges it and moves the task
   to Done, **Request changes** sends your notes back to the same session, **Reject** keeps the branch and records
   why.

Then try **Run Agents in Parallel** on two independent tasks, or **Import Spec Tasks** if you use Kiro, Spec Kit or
Task Master.

## Where your data goes

- Tasks, runs, memory and reports stay in `.agentic-pm/` in your repo. Commit it to share the board, or ignore it.
- The board's MCP server listens on `127.0.0.1` only, behind a random bearer token.
- Agents talk to their own providers under your accounts. The extension adds no service of its own and no telemetry.
- GitHub and Linear are written to only when you sync or create a PR, and each write is listed for you to confirm.
  API keys are kept in VS Code's SecretStorage (your OS keychain).
- **Usage Report** builds an anonymous summary (counts, rates and durations, no titles, paths or text) on your
  machine. It's only shared if you send it.

## Feedback

Design partners: see [docs/design-partners.md](docs/design-partners.md). Bugs and ideas:
[issues](https://github.com/shivamchawla98/proofboard/issues). What changed in each version: [CHANGELOG](CHANGELOG.md).
Product direction: [docs/PRD.md](docs/PRD.md).

## Settings

- `agenticPm.model` — model alias for Claude calls (default `sonnet`). Planning/report calls cost roughly $0.10–0.20 each on sonnet; `haiku` is cheaper.
- `agenticPm.claudePath`, `agenticPm.codexPath`, `agenticPm.acpCommand` — agent binaries.
- `agenticPm.agentMode`, `agenticPm.headlessPermissionMode`, `agenticPm.allowedTools`, `agenticPm.codexSandbox` — how agents run.
- `agenticPm.provisionEnv`, `agenticPm.portBase`, `agenticPm.portsPerTask` — per-task environments.
- `agenticPm.telemetry`, `agenticPm.prices` — cost.

## Develop

```bash
npm install
npm test               # tsc to out/ + unit tests (real git repos, MCP client, hook commands)
npm run test:browser   # board, task form and review webviews in headless Chromium
npm run e2e            # real Claude/Codex/ACP runs; costs about $0.10 each
npm run package        # type-check, bundle to dist/extension.js with esbuild, build the .vsix
```

F5 builds the bundle and opens an Extension Development Host. With watch mode, run `npm run watch` (types) and
`npm run watch:bundle` (the code the host loads) together.

Releases: bump `version` in package.json, add a CHANGELOG entry, then push a tag `vX.Y.Z`. The
[release workflow](.github/workflows/release.yml) builds the `.vsix`, attaches it to a GitHub release and, when the
`VSCE_PAT` / `OVSX_PAT` secrets are set, publishes it as a pre-release to the VS Code Marketplace and Open VSX.

## Layout

`schema.ts` task schema v2 · `ledger.ts` single writer of tasks.json · `graph.ts` dependencies · `evidence.ts` Done gate,
Verify, git diff/fingerprint · `hooks.ts` Claude hooks → status/runs/protected paths · `mcpServer.ts` board MCP + hook
endpoint · `context.ts` per-run agent files · `review.ts`/`reviewHtml.ts` review view · `store.ts` VS Code wrapper · `tree.ts` sidebar ·
`board.ts` Kanban webview · `agent.ts` launching · `agents.ts` adapters + event model · `acp.ts` ACP client ·
`runner.ts` headless runs, budgets · `sync.ts` sync planning + evidence summary · `trackers.ts` GitHub/Linear clients ·
`syncEngine.ts` collect/apply · `syncUi.ts` sync, PR and spec-import commands · `specImport.ts` Kiro/Spec Kit/Task Master · `env.ts` per-task environments · `cost.ts` cost/telemetry/quota · `worktrees.ts` isolated agents + Agents view · `plan.ts` · `todos.ts` ·
`report.ts` · `github.ts` · `integrations.ts` Linear/Asana/Notion clients · `git.ts` · `proc.ts` CLI runner ·
`util.ts`, `mappers.ts` pure helpers (unit-tested).
