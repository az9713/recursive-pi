import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTask, type Family, type Grade, type Snapshot, type Split, type Task } from './tasks.ts';
import { gradeBrowser } from './browser.ts';

const inputLimit = 2 * 1024 * 1024;

export function gradeSnapshot(task: Task, snapshot: Snapshot): Promise<Grade> {
  // Only immutable declared bytes cross the grader boundary. The worker receives neither grader source nor its result.
  const files = Object.fromEntries(task.outputs.filter((path) => path in snapshot).map((path) => [path, Buffer.from(snapshot[path]).toString('base64')]));
  const payload = JSON.stringify({ taskId: task.id, files });
  if (Buffer.byteLength(payload) > inputLimit) throw new Error('Grader input exceeds limit');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Grader timed out')); }, task.browser ? 55_000 : 7000);
    child.stdout.setEncoding('utf8').on('data', (data) => { if (output.length < 8000) output += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { if (errors.length < 2000) errors += data; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error(`Grader failed (${code}): ${errors.slice(0, 1200)}`)); return; }
      try { resolve(JSON.parse(output)); } catch { reject(new Error('Malformed grader response')); }
    });
    child.stdin.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdin.end(payload);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      input += chunk;
      if (Buffer.byteLength(input) > inputLimit) throw new Error('Grader input exceeds limit');
    }
    const { taskId, files } = JSON.parse(input);
    const match = /^(dev|promotion|holdout|transfer)\/(binary|browser|mixed)\/(\d{1,9})\/(\d{1,9})$/.exec(taskId);
    if (!match || !files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Invalid grading request');
    const [, split, family, block, index] = match;
    const task = makeTask(split as Split, family as Family, Number(block), Number(index));
    const snapshot = Object.fromEntries(Object.entries(files).map(([path, value]) => {
      if (!task.outputs.includes(path) || typeof value !== 'string') throw new Error('Invalid grading artifact');
      return [path, Buffer.from(value, 'base64')];
    }));
    const result = task.browser ? await gradeBrowser(snapshot, task.browser) : task.grade(snapshot);
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    process.stderr.write(error instanceof Error ? error.message : 'Grader failed');
    process.exitCode = 1;
  }
}
