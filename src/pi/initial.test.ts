import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, getCurrentTools } from '@earendil-works/pi-ai';
import { runPiSession } from './adapter.ts';
test('promoted tools are exposed at the first request', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'recursive-pi-initial-'));
 try {
  const result = await runPiSession({cwd:dir,agentDir:dir,prompt:'Use tools',mode:'task',evolution:false,initialTools:[{name:'parser',description:'Parse records',parameters:{type:'object',properties:{}},digest:'promoted'}],model:{kind:'faux',responses:[(c: any) => { assert.ok(getCurrentTools(c.messages).some((t: any) => t.name === 'rp_parser')); return fauxAssistantMessage('done'); }]},callbacks:{}});
  const last = result.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.ok(last.content[0]?.type === 'text');
  assert.equal(last.content[0].text, 'done');
 } finally { await rm(dir,{recursive:true,force:true}); }
});
