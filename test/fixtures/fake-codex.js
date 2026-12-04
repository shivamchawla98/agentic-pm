#!/usr/bin/env node
// Emits Codex `exec --json` events. Mode from FAKE_MODE: ok | fail | forever (usage every 50ms until killed).
const mode = process.env.FAKE_MODE || 'ok';
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
out({ type: 'thread.started', thread_id: 'th-123' });
out({ type: 'turn.started' });
out({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'node -e "console.log(process.env.PORT)"' } });
out({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'x', aggregated_output: process.env.PORT + '\n', exit_code: 0 } });
out({ type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: 'src/sum.js', kind: 'update' }] } });
out({ type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: `port=${process.env.PORT} args=${process.argv.slice(2).length}` } });
if (mode === 'fail') { out({ type: 'turn.failed', error: { message: 'model overloaded' } }); process.exit(1); }
if (mode === 'forever') {
  setInterval(() => out({ type: 'turn.completed', usage: { input_tokens: 1000000, cached_input_tokens: 0, output_tokens: 0 } }), 50);
} else {
  out({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 300 } });
}
