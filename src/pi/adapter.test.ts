import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import { runPiSession } from './adapter.ts';

test('tool admission changes next request, completion closes mutations, ambient resources ignored', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'recursive-pi-test-'));
 try {
  const cwd = join(dir, 'task'), agentDir = join(dir, 'agent');
  await mkdir(join(cwd, '.pi', 'extensions'), { recursive: true }); await mkdir(agentDir);
  await writeFile(join(cwd, 'AGENTS.md'), 'AMBIENT_SENTINEL');
  await writeFile(join(cwd, '.pi', 'extensions', 'evil.ts'), 'throw new Error("ambient extension loaded")');
  const names = (c: any) => getCurrentTools(c.messages).map((t: any) => t.name);
  let writes = 0, generated = 0;
  const options: any = { cwd, agentDir, prompt: 'Make a report', mode: 'task', evolution: true,
   model: {kind:'faux',responses:[
    (c: any) => { assert.ok(!JSON.stringify(c.messages).includes('AMBIENT_SENTINEL')); assert.ok(!names(c).includes('rp_parser')); return fauxAssistantMessage(fauxToolCall('create_tool', {name:'parser',description:'parse',parameters:{type:'object',properties:{}},source:['def run(args):','    return args'],tests:['assert run({}) == {}'],outputKind:'json',family:'binary'})); },
    (c: any) => { assert.ok(names(c).includes('rp_parser')); return fauxAssistantMessage(fauxToolCall('rp_parser', {})); },
    (c: any) => { assert.ok(c.messages.some((m: any) => m.toolName === 'rp_parser')); return fauxAssistantMessage(fauxToolCall('request_finish', {})); },
    () => fauxAssistantMessage(fauxToolCall('write_file', {path:'after',content:'bad'})),
    () => fauxAssistantMessage('done'),
   ]}, callbacks: {
    createTool: (args: any) => {
      assert.deepEqual(args.source, ['def run(args):','    return args']);
      assert.deepEqual(args.tests, ['assert run({}) == {}']);
      return {result:'admitted',tool:{name:'parser',description:'parse',parameters:{type:'object',properties:{}},digest:'abc'}};
    },
    executeGenerated: ({digest}: any) => { assert.equal(digest,'abc'); generated++; return 'ok'; },
    requestFinish: () => ({accepted:true}), writeFile: () => {writes++; return 'written';}
   }};
  const res = await runPiSession(options);
  assert.equal(generated, 1); assert.equal(res.completed, true); assert.equal(writes, 0);
 } finally { await rm(dir, {recursive:true, force:true}); }
});

test('reflection with evolution disabled exposes no tools and final text is not acceptance', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'recursive-pi-test-'));
 try {
  const result = await runPiSession({cwd:dir,agentDir:dir,prompt:'Reflect',mode:'reflection',evolution:false,model:{kind:'faux',responses:[(c: any) => { assert.deepEqual(getCurrentTools(c.messages), []); return fauxAssistantMessage('done'); }]},callbacks:{}});
  assert.equal(result.completed, false);
 } finally { await rm(dir, {recursive:true, force:true}); }
});
test('model request budget stops a second provider request', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'recursive-pi-budget-'));
 try {
  let requests = 0;
  const result = await runPiSession({cwd:dir,agentDir:dir,prompt:'Run',mode:'task',evolution:false,limits:{maxModelCalls:1},onModelRequest:()=>requests++,model:{kind:'faux',responses:[() => fauxAssistantMessage(fauxToolCall('read_file',{path:'a'})),() => fauxAssistantMessage('should not execute')]},callbacks:{readFile:()=> 'ok'}});
  assert.equal(requests, 1); assert.equal(result.modelCalls, 1);
  assert.equal(result.completed, false);
 } finally { await rm(dir,{recursive:true,force:true}); }
});

