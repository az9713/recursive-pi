import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { BrowserExpectation, Grade, Snapshot } from './tasks.ts';

/** Grade immutable submitted bytes inside an ephemeral, offline browser container. */
export function gradeBrowser(snapshot: Snapshot, expected: BrowserExpectation): Promise<Grade> {
  const html = Buffer.from(snapshot['index.html'] ?? []);
  if (html.length > 1024 * 1024) throw new Error('Browser input exceeds limit');
  const payload = JSON.stringify({ html: html.toString('base64'), expected });
  return new Promise((resolve, reject) => {
    const name = `recursive-pi-browser-${randomUUID()}`;
    const child = spawn('docker', ['run', '--rm', '-i', '--name', name, '--network', 'none', '--read-only', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--pids-limit', '128', '--memory', '512m', '--cpus', '1',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m', '--shm-size', '64m', 'recursive-pi-browser:1'],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); const cleanup = spawn('docker', ['rm', '-f', name], { windowsHide: true, stdio: 'ignore' }); cleanup.on('error', () => {}); reject(new Error('Browser grader timed out')); }, 45000);
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; if (out.length > 8192) child.kill(); });
    child.stderr.setEncoding('utf8').on('data', chunk => { if (err.length < 2048) err += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error(`Browser grader failed (${code}): ${err.slice(0, 1200)}`)); return; }
      try { resolve(JSON.parse(out)); } catch { reject(new Error('Malformed browser grader response')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(payload);
  });
}
