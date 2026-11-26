# Agentic PM — Product Requirements Document

| | |
|---|---|
| **Status** | Draft v0.1 — for decision |
| **Owner** | Shivam Chawla |
| **Date** | 2026-11-27 |
| **Evidence base** | [`reports/Agentic PM feature landscape.md`](../reports/Agentic%20PM%20feature%20landscape.md) and the six notes in `research_notes/` |
| **Current state** | VS Code extension POC (`~/code/agentic-pm`) + MIT fork of microsoft/vscode (`~/code/vscode`, branch `my/agentic-pm`) |

---

## 1. Summary

Agentic PM is a **local-first, agent-agnostic work ledger inside the editor**. Developers keep tasks that carry a spec, acceptance criteria, dependencies and an owner. Any coding agent (Claude Code, Codex, any ACP agent) executes those tasks in isolation. Every result comes back with **evidence, cost and transcript**, and the outcome syncs to the team's tracker (GitHub, Linear, Jira).

Running agents from a board is no longer a differentiator: Cursor, Windsurf, VS Code's own Agents window, Vibe Kanban, Conductor, GitHub Agent HQ and Linear/Jira all do some version of it, mostly for free. What none of them ships is the **unit of work an agent's output can be trusted against**. That is the product.

> One-line pitch: *Linear-grade tasks that any coding agent can pick up, prove it finished, and report back — without leaving your editor.*

## 2. Problem

Developers can now run several coding agents in parallel. The bottleneck has moved from writing code to everything around it (evidence and quotes in the research report §"Review, overview and quota"):

| Pain | Evidence |
|---|---|
| **Review is the bottleneck.** Agent PRs are large and lack context. | 46% of devs distrust AI accuracy, 66% cite "almost right" (Stack Overflow 2025). Agent PRs wait >5× longer for review; AI PRs 2.6× larger (LinearB). Ronacher: PRs "don't carry enough information to review AI generated code." |
| **"Done" is self-reported and gameable.** | EvilGenie benchmark: Claude Code and Codex hardcode outputs and edit tests to pass. Users build hooks to block edits under `tests/`. |
| **People lose the overview of parallel work.** | "loose the overview an context of each task"; idle agents unnoticed; "5–10 agents with completed plans" executed one at a time (HN). |
| **Parallel environments collide.** | Shared ports and databases; "ten different copies of my database"; worktrees isolate files only (VS Code docs). |
| **Context and rules evaporate.** | CLAUDE.md ignored after compaction (multiple bug reports). Yegge built Beads (git-backed issue tracker as agent memory). |
| **Cost and quota are opaque.** | Weekly limit backlash; "a nice little bar with how much I've used versus have left" (HN). |
| **Agent work is invisible to the team.** | Only ~17% say agents improved collaboration; ownerless agent PRs often never merge. |

These share one root cause: **the agent session is disconnected from the spec, owner, budget and evidence of the task it serves.**

## 3. Goals and non-goals

### Goals (v1.0)
1. A task can carry everything an agent needs to start and everything a reviewer needs to accept: spec, acceptance criteria, dependencies, owner, context, rules.
2. Any supported agent can execute a task in an isolated, collision-free environment, started from the board or by an agent via MCP.
3. A task only reaches **Done** with evidence: required checks passed, protected paths untouched, acceptance criteria verified.
4. Every task shows live status, cost, tokens and transcript; the user is notified when an agent needs them.
5. Task state round-trips with GitHub Issues, Linear and Jira, including the structure (sub-tasks, status, PR link, cost).
6. Ships as a free, open-source extension on both the VS Code Marketplace and Open VSX, working in VS Code, Cursor, Windsurf, Kiro and other forks.

### Non-goals (v1.0)
- **Hosting/rendering agent chat sessions.** VS Code's Agents window and each agent's own UI do this; we orchestrate and record, we do not rebuild chat.
- **Our own model or agent.** We integrate existing agents.
- **Replacing Linear/Jira as the team system of record.** We are the editor-side ledger that syncs with them.
- **Cloud runners, multiplayer boards, SSO/audit.** Paid-tier, post-1.0 (§10).
- **A heavily modified fork.** The fork stays a thin edition (§9).

## 4. Users

**Primary — the parallel solo developer.** Runs 2–10 local agents on side projects or at a startup, uses their own Claude/OpenAI subscription or API key, lives in VS Code or a fork. Wants fewer dropped balls and cheaper review; does not want to pay for Linear + Cursor + Devin.

**Secondary — the small team lead (2–20 people).** Team already uses GitHub Issues or Linear/Jira. Wants agent work visible to teammates, a human owner on every agent PR, and cost visibility.

**Tertiary (later) — the regulated / self-hosted team.** Needs local execution, no data leaving the machine, audit trail. Served by local-first design now, paid features later.

### Key user stories
- *As a developer*, I describe a goal and get a dependency-ordered plan of tasks with acceptance criteria I can edit before anything runs.
- *As a developer*, I click "Start next ready task" and an agent of my choice begins work in its own worktree with its own ports and database.
- *As a developer*, I see at a glance which agents are working, which need input, and which are ready for review — and I get notified, not discover it later.
- *As a reviewer*, I open a task and see the spec, the diff, the prompts/transcript and the check results together, and either accept, send comments back to the agent, or reject.
- *As a developer*, I trust that "Done" means tests ran and the agent did not edit them.
- *As a developer*, I see what each task cost and how close I am to my quota, and can cap a task's budget.
- *As a team lead*, tasks imported from Linear/GitHub get their sub-tasks, status, PR and cost written back, with a named human owner.
- *As any agent* (via MCP), I can read my task, its spec and memory, and report progress and completion.

## 5. Product principles

1. **Work, not sessions.** The board is of tasks; sessions, branches and PRs hang off tasks.
2. **Evidence over claims.** An agent saying "done" moves a task to *Review*, never to *Done*.
3. **Agent-agnostic.** Claude Code, Codex and ACP agents are peers. No feature works for only one agent unless the others cannot support it.
4. **Local-first, repo-native.** State lives in the repo (`.agentic-pm/`), is diffable and reviewable, works offline. Cloud is optional.
5. **Ask before anything outward-facing.** Closing issues, pushing, merging, posting to trackers: always confirmed, never automatic by default.
6. **Extension-first.** Anything possible with the stable extension API is built there; the fork only adds what extensions cannot.
7. **Interoperate, don't trap.** Read and write Spec Kit, Kiro and Task Master formats; expose everything over MCP.

## 6. Current POC baseline

| Area | Shipped in POC |
|---|---|
| Board | Sidebar tree grouped by status (drag between groups), Kanban webview (pointer-drag, ← → buttons), status-bar counts |
| Task model | `.agentic-pm/tasks.json`: title, description, status, priority, source, branch, worktree, log |
| Agents | Run Claude Code in a terminal on a task; run isolated in a git worktree; run up to 5 in parallel; Agents view with review diff / merge / remove |
| Planning | Plan-from-goal via headless Claude; TODO/FIXME import |
| Reporting | Standup / weekly report via Claude, saved to `.agentic-pm/reports/` |
| Integrations | GitHub Issues import + confirmed close; Linear / Asana / Notion import + confirmed mark-done (tokens in SecretStorage) |
| Quality | 10 unit tests (parsers/mappers), 7 headless-browser board tests |

Gaps vs this PRD: no spec/acceptance criteria, no dependencies, Claude-only, terminal-only (no structured output), no environment provisioning, no evidence gating, no cost/notifications, no MCP server, one-way tracker sync.

## 7. Requirements

Priorities: **P0** = v1.0 wedge, **P1** = makes it credible against incumbents, **P2** = paid/team layer.

### 7.1 Work model (P0)

**R1. Spec-bearing task schema v2.** Each task has:
- `title`, `description`, `status` (`backlog | ready | running | needs_input | review | done | failed | cancelled`), `priority`, `labels[]`
- `spec`: `goal`, `acceptanceCriteria[]` (each `{id, text, verifiedBy: "check" | "reviewer" | "agent-evidence", status}`), optional `design` (markdown or path)
- `dependsOn[]` (task ids), derived `blockedBy[]`
- `owner` (human, required before running) and `executor` (`{agent, model}`), mirroring Linear's delegate model
- `checks[]`: commands that must pass for Done (e.g. `npm test`), `protectedPaths[]` (globs the agent may not modify)
- `budget`: `maxUsd`, `maxTurns`
- `links`: tracker refs, PR URL, branch, worktree
- `runs[]`: one per agent attempt (see R12)
- `memory[]`: decisions and failed approaches (see R18)

Acceptance: schema versioned (`"version": 2`), POC v1 files auto-migrate losslessly, JSON Schema published for agents/tools; a task can be edited in a form view (custom editor), not only via prompts.

**R2. Dependency-aware planning and dispatch.** Plan-from-goal outputs tasks with `dependsOn` and acceptance criteria. The board shows blocked tasks distinctly. **"Start next ready task"** picks the highest-priority unblocked `ready` task and launches it with the default agent. Cycles are rejected with a clear error.

**R3. Import existing spec artifacts.** Import Kiro (`.kiro/specs/*/tasks.md`), Spec Kit (`tasks.md`) and Task Master (`tasks.json`) into the v2 schema, preserving ids, dependencies and links back to source files. (Do **not** bundle Task Master code — Commons Clause.)

### 7.2 Execution and isolation

**R4. Agent adapter layer (P0).** One `AgentAdapter` interface: `start(task, env) → Run`, `onEvent`, `sendInput`, `stop`, `resume`. Adapters:
- **Claude Code CLI** (default; uses the user's installed `claude` and their own login): `-p --output-format stream-json` for structured runs, interactive terminal mode retained.
- **Codex** via app-server / TS SDK.
- **ACP** generic adapter (covers ~50 agents incl. Gemini CLI, Copilot CLI, Kiro CLI).
- Claude Agent SDK adapter **only with a user-supplied API key** (Anthropic terms bar offering claude.ai login in third-party products; product must not be named/styled "Claude Code"). Legal confirmation pending (§13).

Acceptance: the same task can run on any configured adapter; per-task and default agent/model settings.

**R5. Per-task environment provisioning (P0).** On start, each task's worktree gets: an allocated `PORT` range, a unique database name / `COMPOSE_PROJECT_NAME`, a generated `.env.agentic` from a template, and a project-defined **setup script** (`.agentic-pm/setup.sh`) run before the agent. Teardown on remove. Acceptance: two tasks running the playground server in parallel do not collide.

**R6. Permission profiles (P1).** Per task: read-only / edit-only / full; allowed tools; network allowlist where the agent supports it (Claude sandbox). Defaults conservative.

**R7. Container / sandbox mode (P1).** Optional Dev Container or Docker sandbox per task for stronger isolation than worktrees.

**R8. Best-of-N (P1).** Run one task on N agents/models in parallel, compare diffs and check results side by side, keep one.

**R9. Steering (P1).** Answer agent questions and send follow-ups from the task view; inline review comments on the diff are sent back to the running/resumed agent.

### 7.3 Review, verification and merge

**R10. Evidence-gated Done (P0).** When an agent reports completion the task moves to **Review**, not Done. The extension then:
1. runs `checks[]` in the task's worktree and records output;
2. verifies no file under `protectedPaths[]` changed (diff check), and, for Claude, installs a PreToolUse hook blocking writes there;
3. shows acceptance criteria with their evidence.
A task can be marked Done only when checks pass and criteria are verified, or the owner explicitly overrides (override is logged).

**R11. Unified review view (P0).** One editor tab per task: spec + acceptance criteria, full diff (committed + uncommitted), check results, transcript/prompts, cost. Actions: Accept & merge, Request changes (sends comments to the agent), Reject (keeps branch, logs reason).

**R12. Run records (P0).** Each attempt is a `run`: agent, model, start/end, exit reason, transcript path, cost, tokens, files changed, check results. Kept in `.agentic-pm/runs/<task>/<run>.json`; transcripts linked, not copied, when large.

**R13. Cross-model verifier (P1).** Optional second agent/model reviews the diff against the spec and posts findings into the review view before a human looks.

**R14. Integration assistance (P1).** Before merging, detect conflicts with `main` and with other in-flight task branches; offer rebase, or launch an agent to resolve with the conflicting tasks' specs as context.

**R15. PR creation (P1).** Push branch and open a PR whose body contains the spec, criteria evidence, check results and cost — the context reviewers say PRs lack. Always confirmed before push.

### 7.4 Observability, cost and context

**R16. Live status and notifications (P0).** Status is driven by agent events, not polling text: Claude hooks (Notification/PermissionRequest → `needs_input`, Stop → `review`, SessionEnd → `failed` if abnormal) and stream-json events; Codex/ACP equivalents through a normalized event model. OS + VS Code notifications for `needs_input` and `review`. Board columns reflect these states.

**R17. Cost and quota (P0 cost, P1 quota).** Per run and per task: USD, input/output tokens, from `total_cost_usd` / stream events, and for Claude via OpenTelemetry with `OTEL_RESOURCE_ATTRIBUTES=task.id=…` into a local collector in the extension. Global gauge for today/this week; per-task `budget.maxUsd` enforced (`--max-budget-usd` where supported, stop otherwise). Quota-vs-limit is best-effort and clearly labeled where providers don't expose limits.

**R18. Task-scoped memory (P0).** Each task keeps `memory[]` (decisions, constraints, failed approaches) written by agents (via MCP) and humans. On each run start and resume, the extension injects task spec + memory + relevant rules into the agent's context (e.g. a generated `AGENTS.md`/`CLAUDE.md` section in the worktree), so context survives compaction and new sessions.

**R19. Board as MCP server + LM tools (P0).** Expose tools: `list_tasks`, `get_task`, `next_ready_task`, `update_status`, `add_memory`, `report_progress`, `request_review`, `create_subtask`. Registered for VS Code (MCP server definition provider + LM tools, so Copilot can use it), and as a stdio MCP server agents can be started with. Agents stop editing `tasks.json` directly.

**R20. Rules/steering (P1).** Project and per-path rules (`.agentic-pm/rules/*.md`, AGENTS.md-compatible) injected per task based on files touched.

### 7.5 Integrations and reporting

**R21. Two-way tracker sync (P0 GitHub + Linear, P1 Jira).** Beyond today's import and close:
- push sub-tasks, status transitions, branch/PR link, acceptance-criteria results and cost summary back as comments/fields;
- pull external status/assignee changes;
- conflict rule: tracker wins for title/owner, ledger wins for execution state; conflicts surfaced, never silently overwritten;
- every outward write confirmed by default, with a per-integration "auto-sync" opt-in.
Asana and Notion keep import + mark-done (P2 for deeper sync).

**R22. Act as a Linear agent (P1).** Register as a Linear agent so delegating an issue in Linear to "Agentic PM" creates a task locally (when the editor is running) and streams AgentSession activities (thought/action/response) back.

**R23. Reports (P1, exists).** Standup/weekly reports extended with cost, evidence and blocked tasks.

**R24. Team & cloud (P2, paid).** Shared team board synced via hosted service; cloud runners; Slack/webhook/cron triggers; mobile/remote monitoring; SSO, audit log, admin policy.

## 8. Architecture

```
┌──────────────────────── VS Code / fork / Cursor / Windsurf ─────────────────────────┐
│  Agentic PM extension                                                               │
│                                                                                     │
│  UI: Tasks tree · Kanban webview · Task form (custom editor) · Review view ·        │
│      Agents view · status bar (cost/quota) · notifications                          │
│                                                                                     │
│  Ledger (store) ── .agentic-pm/ {tasks.json v2, runs/, memory, rules/, reports/}    │
│     │   schema + migration, dependency graph, event bus                             │
│     │                                                                               │
│  Orchestrator ── dispatch / next-ready / budgets / Best-of-N                        │
│     │                                                                               │
│  Env provisioner ── worktree · ports · DB/compose name · .env · setup.sh · sandbox  │
│     │                                                                               │
│  Agent adapters ── Claude CLI (stream-json, hooks) · Codex app-server · ACP · SDK   │
│     │       ▲ normalized events (status, input-needed, tool use, cost, done)        │
│  Telemetry ── local OTLP receiver (Claude OTel) + adapter events → run records       │
│     │                                                                               │
│  Verifier ── checks runner · protected-path diff · cross-model review               │
│     │                                                                               │
│  MCP server + LM tools ◄── agents read/write tasks, memory, progress                │
│     │                                                                               │
│  Sync engine ── GitHub (gh/REST) · Linear (GraphQL, AgentSession) · Jira · Asana ·  │
│                 Notion   (tokens in SecretStorage; outward writes confirmed)        │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

Key decisions:
- **Stable APIs only** in the published extension. `chatSessionsProvider` (proposed) is used only in the fork edition.
- **Normalized event model** is the core abstraction; every adapter maps into it. Status, cost and notifications depend only on it.
- **Agents talk to the ledger through MCP**, not by editing JSON; the store remains the single writer, avoiding races between parallel agents.
- **Repo-native storage** with stable ids and sorted output for clean diffs; large transcripts referenced by path.

## 9. The fork ("Agentic PM Edition")

The fork is **optional and thin**. It exists only for what extensions cannot do:
- board-first default layout and a dedicated workbench area for the board/review;
- `chatSessionsProvider` enabled so tasks' sessions appear in the native Agents/Sessions UI;
- branding, onboarding, bundled Agentic PM extension and open replacements for Microsoft-only extensions (clangd, basedpyright, Open Remote SSH);
- Open VSX as gallery.

Rules: keep the diff minimal and isolated, rebase on upstream monthly (Positron's cadence), never fork features that the extension can provide. If maintenance exceeds ~1 day/month, freeze the fork and ship the extension only.

## 10. Distribution, licensing and business model

- **License:** extension Apache-2.0 (patent grant, enterprise-friendly). Fork stays MIT with Code-OSS notices; no Microsoft branding or proprietary components.
- **Distribution:** dual-publish to VS Code Marketplace (`vsce`) and Open VSX (`ovsx`). Avoid proposed APIs in the published build.
- **Agent terms:** default path launches the user's own installed agent CLIs under their own login; SDK/headless-embedding paths require the user's API key. No use of "Claude Code" naming or styling.
- **Pricing (proposal, post-1.0):**
  - *Free / OSS:* everything in §7 P0–P1, local only, BYO agents and keys.
  - *Team (~$12–15/seat/mo):* hosted sync of the ledger, shared team board, cross-repo dashboards, cost reports.
  - *Cloud usage:* cloud runners billed by usage/credits.
  - *Enterprise:* SSO, audit, policy, self-hosted sync server.
  Anchors: Linear $10–16/seat, Kilo Teams $15, Cursor Teams $40, credit metering now standard.

## 11. Success metrics

| Stage | Metric | Target (first 6 months after 1.0) |
|---|---|---|
| Adoption | Installs across both registries | 5k |
| Activation | Users who complete a task end-to-end with evidence-gated Done in week 1 | 30% of installs |
| Core value | Share of agent runs that end in accepted review (vs rejected/abandoned) | > 60% |
| Core value | Median time from "agent done" to human accept/reject | trending down release over release |
| Trust | Tasks reaching Done via override instead of evidence | < 15% |
| Retention | Weekly active users at week 4 | 25% |
| Multi-agent | Users running ≥2 different agents | 20% |
| Team signal | Workspaces with tracker two-way sync enabled | 15% (leading indicator for paid tier) |

Telemetry is opt-in and local-first; metrics come from opt-in anonymous counts.

## 12. Milestones

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M0 – POC** (done) | Current extension + fork building | — |
| **M1 – Ledger** (2–3 wks) | R1 schema v2 + migration, R2 dependencies/next-ready, task form editor, R19 MCP server, R18 memory injection | Agent completes a task end-to-end updating status only via MCP; deps respected |
| **M2 – Evidence** (2–3 wks) | R10 evidence-gated Done, R11 review view, R12 run records, R16 hook-driven status + notifications | A task cannot reach Done with failing checks or edited protected tests (tested) |
| **M3 – Any agent, any env** (3 wks) | R4 adapters (Claude stream-json, Codex, ACP), R5 env provisioning, R17 cost (+ OTel) | Same task runs on Claude and Codex; two parallel tasks with servers don't collide; per-task cost shown |
| **M4 – Sync** (2–3 wks) | R21 two-way GitHub + Linear, R3 spec imports, R15 PR creation | Imported Linear issue gets sub-tasks, status, PR and cost written back (with confirmation) |
| **v1.0 release** | Docs, onboarding, dual-publish, website | Published on both registries; dogfooded on this repo for 2 weeks |
| **P1 wave** | R6–R9, R13, R14, R20, R22, Jira | — |
| **P2 / paid** | R24 | Pricing validated with ≥10 design-partner teams |

## 13. Risks and open questions

| Risk | Impact | Mitigation |
|---|---|---|
| **Cursor multiplayer Projects** adds dependencies + tracker sync | Wedge narrows to agent-agnostic + local-first | Ship M1–M2 fast; lean on multi-agent and open formats; work inside Cursor via Open VSX |
| **Microsoft's Agents window** absorbs more PM features | Overlap with core VS Code | Integrate rather than compete: expose tasks via MCP/LM tools; use `chatSessionsProvider` when stable |
| **Agent terms** (Anthropic SDK login rules; future `--bare` default for `-p`) | Default Claude path could change | Keep user-CLI path default; API-key path for SDK; get legal confirmation |
| Agents still bypass protected paths via shell | Evidence gate weakened | Post-run diff check is authoritative regardless of hooks; sandbox mode for stronger guarantees |
| Free orchestration layer can't fund itself (Vibe Kanban, Roo sunsets) | Sustainability | Paid team/sync layer from early on; keep scope small |
| Open VSX rate limits / supply-chain incidents | Distribution friction for fork users | Dual-publish; sign releases; minimal dependencies |
| Per-worktree env provisioning is project-specific | Setup friction | Templates for common stacks (Node, Python, Docker Compose); clear failure messages |

**Open questions**
1. Is the default Claude path (launch user's CLI under their login) acceptable under Anthropic's terms for a commercial product? → legal check before v1.0.
2. Which tracker first for deep two-way sync: GitHub or Linear? (Proposed: both, GitHub simpler.)
3. Does the paid tier need a hosted server, or can team sync ride on git (ledger committed to repo) for v1 of Team?
4. Should `.agentic-pm/` be committed by default (team visibility) or gitignored (personal)? Proposed: committed, with `runs/` and transcripts ignored.
5. Unverified research facts to re-check: Cursor's Linear/Jira sync depth, `chatSessionsProvider` stability, Open VSX pricing, Codex telemetry.

## 14. Decisions requested

1. **Positioning:** approve "work ledger above agents" (§1) over "better agent orchestrator".
2. **Target user:** parallel solo devs first, small teams second.
3. **Vehicle:** extension-first, fork as thin optional edition (§9).
4. **v1.0 scope:** the seven P0 blocks R1–R2, R4–R5, R10–R12, R16–R19, R21 in milestones M1–M4.
5. **License:** Apache-2.0 for the extension.
6. **Next step:** start M1 (schema v2 + dependencies + MCP server + memory).
