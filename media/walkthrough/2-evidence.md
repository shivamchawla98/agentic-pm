# Make "done" mean done

Open a task's details (✎ on a card) and give it what a reviewer needs:

| Field | What it does |
|---|---|
| **Goal** and **acceptance criteria** | Sent to the agent; criteria are checked off with evidence in review |
| **Checks** | Commands that must pass, e.g. `npm test`. Run on Verify and before Done |
| **Protected paths** | Globs the agent may not change, e.g. `test/**`. Edits are refused while it runs and caught again in the diff |
| **Budget** | Max USD and turns for the agent on this task |

A task can only move to **Done** when its checks pass, no protected file changed and its criteria are verified. You can still override, but the reason is recorded.
