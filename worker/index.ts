import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export type Files = Record<string, Uint8Array | string>;
export type Snapshot = Record<string, Uint8Array>;
export type WorkerResult = { ok: boolean; error?: string; exitCode?: number; timedOut?: boolean; stdout?: string; stderr?: string; truncated?: boolean };
export type WorkerOptions = { fixtures?: Files; readOnly?: boolean; image?: string; timeoutSeconds?: number; signal?: AbortSignal };
const DEFAULT_IMAGE = 'recursive-pi-worker:1';
const MAX_INPUT = 4 * 1024 * 1024;

function encoded(files: Files): Record<string,string> {
  const entries = Object.entries(files);
  if (entries.length > 256) throw new Error('Too many files');
  let total = 0;
  return Object.fromEntries(entries.map(([name, value]) => {
    if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').some(x => !x || x === '.' || x === '..')) throw new Error('Invalid file path');
    const data = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
    total += data.length;
    if (data.length > 1048576 || total > MAX_INPUT) throw new Error('Files exceed size limit');
    return [name, data.toString('base64')];
  }));
}
function docker(args: string[], input = '', timeoutMs = 15000, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Docker operation aborted')); return; }
    const child = spawn('docker', args, { stdio: ['pipe','pipe','pipe'], windowsHide: true });
    const abort = () => { child.kill(); reject(new Error('Docker operation aborted')); };
    signal?.addEventListener('abort', abort, {once:true});
    let out = '', err = '', overflow = false;
    const timer = setTimeout(() => { child.kill(); reject(new Error('Docker operation timed out')); }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; if (out.length > 8 * 1024 * 1024) { overflow = true; child.kill(); } });
    child.stderr.on('data', chunk => { if (err.length < 8192) err += chunk; });
    child.on('error', e => { signal?.removeEventListener('abort', abort); clearTimeout(timer); reject(new Error(`Docker unavailable: ${e.message}`)); });
    child.on('close', code => { signal?.removeEventListener('abort', abort); clearTimeout(timer); if (overflow) reject(new Error('Docker output exceeded limit')); else if (code !== 0) reject(new Error(`Docker failed: ${err.slice(0,1024)}`)); else resolve(out); });
    child.stdin.on('error', () => {}); child.stdin.end(input);
  });
}
export class DockerWorker {
  private id: string; private readOnly: boolean; private timeout: number; private signal?: AbortSignal;
  private constructor(id: string, readOnly: boolean, timeout: number, signal?: AbortSignal) { this.id = id; this.readOnly = readOnly; this.timeout = timeout; this.signal = signal; }
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  static async create(options: WorkerOptions = {}): Promise<DockerWorker> {
    const files = encoded(options.fixtures ?? {});
    const timeout = Math.max(1, Math.min(30, options.timeoutSeconds ?? 10));
    await docker(['version','--format','{{.Server.Version}}'], '', 15000, options.signal);
    const name = `recursive-pi-${randomUUID()}`;
    const readOnly = options.readOnly === true;
    const cleanup = () => { void docker(['rm','-f',name], '', 5000).catch(() => {}); };
    // Retrying handles a daemon that finishes creating the named container after the CLI was killed.
    const abortCleanup = () => { cleanup(); for (const delay of [250, 1000, 3000, 10000, 30000]) setTimeout(cleanup, delay).unref(); };
    options.signal?.addEventListener('abort', abortCleanup, {once:true});
    try { await docker(['run','-d','--name',name,'--network','none','--read-only','--cap-drop','ALL','--cap-add','SETUID','--cap-add','SETGID','--cap-add','KILL','--security-opt','no-new-privileges','--pids-limit','64','--memory','256m','--cpus','1','--tmpfs',`/workspace:rw,nosuid,nodev,noexec,size=16m,uid=${readOnly ? 0 : 1000},gid=${readOnly ? 0 : 1000},mode=0755`,'--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=16m','--workdir','/workspace', options.image ?? DEFAULT_IMAGE], '', 15000, options.signal); } catch (e) { cleanup(); throw e; }
    const worker = new DockerWorker(name, readOnly, timeout, options.signal);
    try { const seeded = await worker.call({op:'seed', files}, readOnly ? '0' : '1000'); if (!seeded.ok) throw new Error(seeded.error ?? 'Could not seed worker'); return worker; }
    catch (e) { await worker.dispose(); throw e; }
  }
  private call(payload: Record<string, unknown>, user = '0'): Promise<any> {
    const job = this.queue.then(async () => {
      if (this.closed) throw new Error('Worker is closed');
      try { return JSON.parse(await docker(['exec','-i','--user',user,this.id,'python','-I','/opt/recursive-pi/runner.py'], JSON.stringify(payload), (this.timeout + 10)*1000, this.signal)); }
      catch (e) { this.closed = true; await docker(['rm','-f',this.id]).catch(() => {}); throw e; }
    });
    this.queue = job.catch(() => {}); return job;
  }
  shell(command: string): Promise<WorkerResult> { if (Buffer.byteLength(command)>65536) throw new Error('Command too large'); return this.call({op:'shell',command,timeout:this.timeout}); }
  runPython(source: string, input: unknown = null): Promise<WorkerResult> { if (Buffer.byteLength(source)>262144) throw new Error('Source too large'); const stdin = JSON.stringify(input); if (Buffer.byteLength(stdin)>MAX_INPUT) throw new Error('Input too large'); return this.call({op:'python',source,stdin,timeout:this.timeout}); }
  async readFile(path: string): Promise<Uint8Array> { const r = await this.call({op:'read',path}, '1000'); if (!r.ok) throw new Error(r.error); return Buffer.from(r.data,'base64'); }
  async writeFile(path: string, content: Uint8Array | string): Promise<void> { if (this.readOnly) throw new Error('Worker is read-only'); const data = encoded({[path]:content})[path]; const r = await this.call({op:'write',path,data}, '1000'); if (!r.ok) throw new Error(r.error); }
  async snapshot(): Promise<Snapshot> { const r = await this.call({op:'snapshot'}); if (!r.ok) throw new Error(r.error); return Object.fromEntries(Object.entries(r.files as Record<string,string>).map(([k,v]) => [k,Buffer.from(v,'base64')])); }
  async dispose(): Promise<void> { await this.queue; if (!this.closed) { this.closed = true; await docker(['rm','-f',this.id]); } }
}
export async function runAuthorTests(source: string, tests: string, fixtures: Files = {}, options: {image?: string} = {}): Promise<WorkerResult> { const worker = await DockerWorker.create({fixtures,image:options.image}); try { return await worker.runPython(`${source}\n\n${tests}`); } finally { await worker.dispose(); } }
export async function runHook(source: string, input: unknown, snapshot: Snapshot, options: {timeoutMs?: number; image?: string} = {}): Promise<WorkerResult> {
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) throw new Error('timeoutMs must be a positive finite number');
  if (Buffer.byteLength(source)>262144) throw new Error('Source too large');
  const stdin = JSON.stringify(input);
  if (Buffer.byteLength(stdin)>MAX_INPUT) throw new Error('Input too large');
  const files = encoded(snapshot);
  const name = `recursive-pi-${randomUUID()}`;
  const bootstrap = `import contextlib, io, json, runpy, sys
request = json.load(sys.stdin)
def invoke(payload):
    sys.stdin = io.StringIO(json.dumps(payload))
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        runpy.run_path('/opt/recursive-pi/runner.py', run_name='__main__')
    return json.loads(output.getvalue())
result = invoke({'op': 'seed', 'files': request['files']})
if result.get('ok'):
    result = invoke({'op': 'python', 'source': request['source'], 'stdin': request['stdin'], 'timeout': 10})
print(json.dumps(result, separators=(',', ':')))
`;
  const controller = new AbortController();
  const cleanup = () => { void docker(['rm','-f',name], '', 5000).catch(() => {}); };
  const abortCleanup = () => { cleanup(); for (const delay of [250, 1000, 3000, 10000, 30000]) setTimeout(cleanup, delay).unref(); };
  controller.signal.addEventListener('abort', abortCleanup, {once:true});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = docker(['run','--rm','-i','--name',name,'--network','none','--read-only','--cap-drop','ALL','--cap-add','SETUID','--cap-add','SETGID','--cap-add','KILL','--security-opt','no-new-privileges','--pids-limit','64','--memory','256m','--cpus','1','--tmpfs','/workspace:rw,nosuid,nodev,noexec,size=16m,uid=0,gid=0,mode=0755','--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=16m','--workdir','/workspace',options.image ?? DEFAULT_IMAGE,'python','-I','-c',bootstrap], JSON.stringify({files,source,stdin}), 25000, controller.signal).then(out => JSON.parse(out) as WorkerResult).catch(e => { if (!controller.signal.aborted) abortCleanup(); throw e; });
  if (options.timeoutMs === undefined) return work;
  const deadline = new Promise<WorkerResult>(resolve => { timer = setTimeout(() => { resolve({ok:false,timedOut:true,error:'Hook wall deadline exceeded'}); controller.abort(); }, options.timeoutMs); });
  try { return await Promise.race([work, deadline]); } finally { if (timer) clearTimeout(timer); }
}

// A successful probe is provisional: {} may be invalid for a tool's domain.
export async function checkToolContract(source: string, options: {image?: string} = {}): Promise<WorkerResult> {
  if (Buffer.byteLength(source)>262144) throw new Error('Source too large');
  const probe = `import ast, inspect, json, sys
source = json.load(sys.stdin)
tree = ast.parse(source)
functions = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == 'run']
if len(functions) != 1 or isinstance(functions[0], ast.AsyncFunctionDef):
    raise ValueError('expected one synchronous top-level run function')
namespace = {'__name__': '__contract_probe__'}
exec(compile(tree, '<tool>', 'exec'), namespace)
fn = namespace.get('run')
if not inspect.isfunction(fn): raise ValueError('run must be a function')
inspect.signature(fn).bind({})
try:
    result = fn({})
except Exception:
    pass  # The empty object need not satisfy domain-specific required fields.
else:
    json.dumps(result, allow_nan=False)
`;
  const worker = await DockerWorker.create({timeoutSeconds:3,image:options.image});
  try { return await worker.runPython(probe,source); } finally { await worker.dispose(); }
}
