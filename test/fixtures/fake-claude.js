#!/usr/bin/env node
// Emits Claude `-p --output-format stream-json --verbose` events.
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
out({ type: 'system', subtype: 'init', session_id: 'sess-9', model: 'claude-sonnet' });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Fixing it.' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'src/sum.js' } }] } });
out({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'denied' }] } });
out({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1795750200, status: 'allowed' } } } });
out({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.0421, num_turns: 4, usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 900, cache_creation_input_tokens: 40 } });
