# Run an agent in its own worktree

**Run Agent With…** asks for a task, an agent and where to run:

- **Claude Code**: needs the `claude` CLI, signed in
- **Codex**: needs the `codex` CLI, signed in (`codex login`). Set `agenticPm.codexModel` if your account needs a specific model
- **ACP agent**: any Agent Client Protocol agent, set in `agenticPm.acpCommand`

Choose **In an isolated worktree** to run several at once: each task gets its own branch, folder, port block (`PORT`), `.env.agentic` file and optional `.agentic-pm/setup.sh`, so parallel dev servers don't collide.

The agent talks to the board through its MCP server: it reads its task, records decisions, creates subtasks and calls `request_review` when finished. You get a notification when it needs you.

Settings worth knowing: `agenticPm.agentMode` (terminal or headless) and `agenticPm.allowedTools`.
