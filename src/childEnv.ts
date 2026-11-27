// Environment for agent processes. No vscode import: used by the headless runner and tests.

/**
 * Variables a parent Claude Code session sets for its own children. An agent launched from an editor that was itself
 * started inside a Claude session must not inherit them (it would think it is a sub-session: no transcript, wrong
 * messaging socket). User configuration such as CLAUDE_CODE_USE_BEDROCK is kept.
 */
export const PARENT_SESSION_VARS = ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_SSE_PORT'];

/** Environment for an agent process: the editor's, minus parent-session markers, plus `extra`. */
export function agentEnv(extra: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of PARENT_SESSION_VARS) delete env[k];
  return { ...env, ...extra };
}

/** For vscode terminals, which merge into the editor's environment: null unsets a variable. */
export function terminalEnv(extra: Record<string, string> = {}): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const k of PARENT_SESSION_VARS) if (k in process.env) out[k] = null;
  return { ...out, ...extra };
}
