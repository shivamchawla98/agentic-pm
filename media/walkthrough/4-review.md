# Review with evidence, then decide

**Review Task** opens one page with everything: the diff, checks, criteria, protected-path result, every run with its cost and transcript.

- **✓ Accept & merge**: passes the evidence gate, merges the task branch (or its pull request on GitHub), marks Done
- **↻ Request changes**: your feedback is saved to task memory and the same agent session resumes with it
- **✕ Reject**: saved as a failed approach so the next attempt avoids it; the branch is kept

Agents in a sandbox that can't run `git commit` leave their changes in the worktree; Accept offers to commit them for you.
