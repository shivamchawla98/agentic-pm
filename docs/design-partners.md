# Design partner guide

Thanks for trying Proofboard early. This page is everything you need: what we're asking, how to set up, what to try
in week one, and what to send back.

## What we're asking

- **Two weeks** of using it on a real repo, for work you'd hand to an agent anyway. About **three tasks a week** run
  through the board is enough.
- **Once a week**: send your usage report and answer three questions (below). Five minutes.
- **One 20-minute call** at the end of week two.

What we want to learn: whether "done means evidence" makes agent work easier to trust and review, whether the board
saves you time over running agents by hand, and what's missing.

## Setup (10 minutes)

1. Install the `.vsix` you were sent: **Extensions** → `…` → **Install from VSIX…**, then reload.
   VS Code 1.101 or later, macOS or Linux.
2. Make sure at least one agent CLI works in a terminal on its own:
   - Claude Code: `claude` (signed in)
   - Codex: `codex login`, then `codex exec "say hi"`
   - Any ACP agent: set `agenticPm.acpCommand`
3. Open a git repo with at least one commit. The **Get started** walkthrough opens; follow its first step.
4. Optional: `gh auth login` for GitHub issues and PRs, or **Connect Project Tool** for Linear.

## Week one

| When | Try | Why |
|---|---|---|
| Day 1 | One small task with an acceptance criterion and a check (`npm test`, `pytest`, …). Run it with ⑂, review it with 👁. | The core loop: run, verify, review. |
| Day 2–3 | A task with a **protected path** (e.g. your tests) and a **budget**. Use **Request changes** at least once. | Guardrails, and sending feedback to the same session. |
| Day 3–4 | **Run Agents in Parallel** on two or three independent tasks. | Worktrees, per-task ports, reviewing several at once. |
| Day 4–5 | Bring your own plan: **Import Spec Tasks** (Kiro, Spec Kit, Task Master), **Import GitHub Issues**, Linear, or **Plan from goal**. | Getting real work onto the board. |
| Any time | If you use GitHub or Linear: **Sync with Trackers** after a review, and **Create Pull Request**. | Whether the evidence reports are useful to your team. |

Use whichever agent you normally use. Trying a second one (Claude and Codex, say) on similar tasks is very useful.

Week two: just use it for real work. Skip whatever doesn't fit.

## Every week: send this

1. Run **Proofboard: Usage Report**, pick **Last 7 days**, and copy the whole document into your reply.
   It holds only counts, rates and durations: no task titles, file paths, URLs, prompts or review text. Read it
   before sending.
2. Answer three questions, a sentence or two each:
   - What was the most useful moment this week?
   - Where did you get stuck, or fall back to running the agent by hand? Why?
   - What did you expect it to do that it didn't?

Screenshots and screen recordings of anything confusing are very welcome.

## Good to know

- **Pre-release.** Expect rough edges. Your board is a plain JSON file (`.agentic-pm/tasks.json`), so nothing is
  locked in.
- **Costs** are your agents' normal costs under your own accounts. Set a budget on tasks while you try it.
  Codex reports tokens, not dollars, so its cost only shows if you set `agenticPm.prices`.
- **Windows** is not supported yet.
- **Linear**: teams without an "In Review" state show tasks under review as In Progress.
- **Nothing is sent to us.** There's no telemetry. The only thing we see is what you send.

## Removing it

Uninstall the extension, then, if you want a clean repo:

- delete `.agentic-pm/` (the board) and `.env.agentic`;
- delete the worktree folder next to your repo (`../<repo>-agents/`) and run `git worktree prune`;
- delete leftover branches: `git branch --list 'task/*'`.
