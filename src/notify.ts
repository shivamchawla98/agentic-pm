import { execFile } from 'child_process';

/** Best-effort OS notification for when the editor is in the background (PRD R16). Never throws. */
export function osNotify(title: string, body: string) {
  const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  try {
    if (process.platform === 'darwin') {
      execFile('osascript', ['-e', `display notification "${q(body)}" with title "${q(title)}"`], () => {});
    } else if (process.platform === 'linux') {
      execFile('notify-send', [title, body], () => {});
    }
  } catch { /* no notifier available */ }
}
