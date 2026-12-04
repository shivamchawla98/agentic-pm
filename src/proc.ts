import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ExecResult { stdout: string; stderr: string; code: number; }

/** Extension hosts often start without the user's shell PATH, so add common bin dirs. */
export function envWithPath(): NodeJS.ProcessEnv {
  const extra = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  return { ...process.env, PATH: [...extra, process.env.PATH ?? ''].join(path.delimiter) };
}

export function run(cmd: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<ExecResult> {
  return new Promise(resolve => {
    const child = execFile(cmd, args, { cwd, env: envWithPath(), timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
        resolve({ stdout: String(stdout), stderr: String(stderr) || (err && code !== 0 ? err.message : ''), code });
      });
    // Close stdin: `claude -p` otherwise waits 3s for piped input before starting.
    child.stdin?.end();
  });
}

export function claudeBin(): string {
  const configured = vscode.workspace.getConfiguration('agenticPm').get<string>('claudePath');
  if (configured) return configured;
  const local = path.join(os.homedir(), '.local', 'bin', 'claude');
  return fs.existsSync(local) ? local : 'claude';
}

export function claudeModel(): string {
  return vscode.workspace.getConfiguration('agenticPm').get<string>('model') || 'sonnet';
}

/** Runs Claude Code headless and returns its final text answer. */
export async function askClaude(prompt: string, cwd: string): Promise<string> {
  const res = await run(claudeBin(), ['-p', prompt, '--output-format', 'json', '--model', claudeModel()], cwd, 300_000);
  if (res.code !== 0 && !res.stdout) throw new Error(`claude failed: ${res.stderr.slice(0, 300)}`);
  let parsed: any;
  try { parsed = JSON.parse(res.stdout); } catch { throw new Error(`Unexpected claude output: ${res.stdout.slice(0, 300)}`); }
  if (parsed.is_error) throw new Error(`claude error: ${String(parsed.result).slice(0, 300)}`);
  return String(parsed.result ?? '');
}
