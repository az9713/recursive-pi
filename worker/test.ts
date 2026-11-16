import assert from 'node:assert/strict';
import { DockerWorker, runAuthorTests, runHook, checkToolContract } from './index.ts';

const w = await DockerWorker.create({fixtures:{'in/data.bin':new Uint8Array([0,255,23])},timeoutSeconds:1});
try {
  assert.deepEqual([...await w.readFile('in/data.bin')],[0,255,23]);
  await w.writeFile('out/a.txt','hello');
  assert.equal((await w.shell('cat out/a.txt')).stdout,'hello');
  assert.equal((await w.runPython('import json,sys; print(json.load(sys.stdin)["x"])',{x:42})).stdout,'42\n');
  assert.equal((await w.shell('sleep 4')).timedOut,true);
  assert.equal((await w.runPython('print("x"*50000)')).truncated,true);
  assert.equal((await w.shell('test ! -S /var/run/docker.sock')).ok,true);
  assert.equal((await w.runPython('import socket; socket.create_connection(("1.1.1.1",53),1)')).ok,false);
  await assert.rejects(w.writeFile('../outside','bad'));
  const snap = await w.snapshot();
  assert.deepEqual([...snap['in/data.bin']],[0,255,23]);
  const started = Date.now();
  const expired = await runHook('import time; time.sleep(20)', {}, snap, {timeoutMs: 100});
  assert.equal(expired.timedOut, true);
  assert.ok(Date.now() - started < 3000);
  const readable = await runHook('import json,sys\nfrom pathlib import Path\nprint(json.dumps([Path("out/a.txt").read_text(),json.load(sys.stdin)]))', {x:42}, snap, {timeoutMs:10000});
  assert.equal(readable.ok,true);
  assert.deepEqual(JSON.parse(readable.stdout!), ['hello',{x:42}]);
  const hook = await runHook('from pathlib import Path\nPath("out/a.txt").write_text("changed")',{},snap);
  assert.equal(hook.ok,false);
  assert.equal(Buffer.from(snap['out/a.txt']).toString(),'hello');
  assert.equal((await runAuthorTests('def f(x): return x+1','assert f(2)==3')).ok,true);
  assert.equal((await runAuthorTests('def f(x): return x','assert f(2)==3')).ok,false);
  assert.equal((await checkToolContract('def run(args): return args')).ok,true);
  assert.equal((await checkToolContract('def run(args): return args["required"]')).ok,true);
  assert.equal((await checkToolContract('def run(): return {}')).ok,false);
  assert.equal((await checkToolContract('def run(args): return {1, 2}')).ok,false);
  await w.shell('ln -s /etc/passwd badlink');
  await assert.rejects(w.snapshot(),/symbolic link/);
} finally { await w.dispose(); }
const fresh = await DockerWorker.create();
try { assert.deepEqual(await fresh.snapshot(),{}); } finally { await fresh.dispose(); }
console.log('worker checks passed');
