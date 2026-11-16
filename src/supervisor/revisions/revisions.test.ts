import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RevisionRegistry, artifactDigest, digest, applyProposal, type Proposal, type Tool } from './index.ts';
import { decidePromotion, type Evaluation } from './policy.ts';

const evaluation: Evaluation = { authorTests: true, runnerContract: true, independentBehavior: true, mandatoryChecks: true, evaluationCost: 2,
  replays: (['target', 'target', 'guard'] as const).map((role) => ({ role, candidateQuality: 1, incumbentQuality: 1, candidateCost: 8, incumbentCost: 10, withinBudget: true })),
};
function proposal(baseDigest: string): Proposal {
  const source = 'def run(payload): return payload';
  const tests = 'assert True';
  const sourceDigest = artifactDigest(source), testsDigest = artifactDigest(tests);
  const tool: Tool = { name: 'parse', description: 'Parse input', parameters: { type: 'object', properties: {} }, entryPoint: 'run',
    outputKind: 'json', families: ['binary'], sourceDigest, testsDigest, dependencies: [], active: true };
  return { baseDigest, family: 'binary', evidenceRunIds: ['run1'], expectedBenefit: 'Reuse parsing',
    operations: [{ op: 'put', kind: 'tool', value: tool }], artifacts: { [sourceDigest]: source, [testsDigest]: tests } };
}
function setup(fn) { const dir=mkdtempSync(join(tmpdir(),'revision-')); const r=new RevisionRegistry(dir); try { fn(r,dir); } finally { r.close(); rmSync(dir,{recursive:true,force:true}); } }
test('promotion, stale proposal, rollback and reopen', () => setup((registry, dir) => {
  const seed = registry.initialize();
  const candidate = proposal(seed);
  const receipt = registry.commit(candidate, 'stage-b-v1', evaluation);
  assert.equal(receipt.accepted, true);
  const promoted = receipt.candidate;
  assert.ok(typeof promoted === 'string');
  assert.equal(registry.active().digest, promoted);
  assert.deepEqual(registry.commit(candidate, 'stage-b-v1', evaluation).reasons, ['stale_parent']);
  registry.rollback(promoted, seed, 'reproducible failure');
  assert.equal(registry.active().digest, seed);
  assert.deepEqual(registry.commit(candidate, 'stage-b-v1', evaluation).reasons, ['candidate_quarantined']);
  const reopened = new RevisionRegistry(dir);
  try { assert.equal(reopened.active().digest, seed); assert.equal(reopened.receipts().length, 4); }
  finally { reopened.close(); }
}));
test('uncommitted staged bundle cannot change pointer and corruption prevents startup',()=>setup((r,dir)=>{ const seed=r.initialize(); const p=proposal(seed); const d=r.stage(applyProposal(r.active().bundle,p)); assert.equal(r.active().digest,seed); const other=new RevisionRegistry(dir); assert.equal(other.active().digest,seed); other.close(); writeFileSync(join(dir,'bundles',seed+'.json'),'{}'); assert.throws(()=>r.active()); assert.throws(()=>r.load(d.replace(/^./,d[0]==='a'?'b':'a'))); }));
test('whole resulting graph rejects dangling hooks and absent evidence', () => setup((registry) => {
  const candidate = proposal(registry.initialize());
  const operation = candidate.operations[0];
  assert.ok(operation.op === 'put');
  candidate.operations.push({ op: 'put', kind: 'hook', value: { id: 'check', event: 'before_done', family: 'binary',
    toolDigest: digest(operation.value), inputScope: 'artifact_snapshot', arguments: {} } });
  const receipt = registry.commit(candidate, 'pe-reference-v1', evaluation);
  assert.equal(receipt.accepted, true);
  assert.ok(typeof receipt.candidate === 'string');
  const next: Proposal = { baseDigest: receipt.candidate, family: 'binary', evidenceRunIds: ['run1'], expectedBenefit: 'remove',
    operations: [{ op: 'remove', kind: 'tool', id: 'parse' }], artifacts: {} };
  assert.throws(() => applyProposal(registry.active().bundle, next), /invalid_hook/);
  next.operations = [{ op: 'put', kind: 'note', value: { id: 'note', family: 'binary', text: 'Try parsing',
    sourceRunId: 'other', applicability: 'exports', expiresAt: '2030-01-01T00:00:00Z' } }];
  assert.throws(() => applyProposal(registry.active().bundle, next), /note_evidence_missing/);
}));
test('policy prevents regressions and distinguishes reference',()=>{ const bad={...evaluation,independentBehavior:false,replays:[]}; assert.equal(decidePromotion('pe-reference-v1',bad).accepted,true); assert.equal(decidePromotion('stage-b-v1',bad).accepted,false); const regression={...evaluation,replays:evaluation.replays.map((x,i)=>({...x,candidateQuality:i===0?0.5:1}))}; assert.ok(decidePromotion('stage-b-v1',regression).reasons.includes('quality_regression')); });
