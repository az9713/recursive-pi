import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { ARMS, FAMILIES, analyze, planSampleSize, prepareBenchmark, runBenchmark, type Config, type RunnerInput } from './benchmark.ts';

const config: Config = { seed: 'seed', split: 'dev', blocks: [1, 2], budgets: { modelCost: 10, computeCost: 10, elapsedSeconds: 100 }, manifest: { model: 'fake', pricing: 'fixed' }, bootstrapSamples: 100 };
const fake = async (input: RunnerInput) => ({ tasks: input.tasks.map(() => ({ score: input.arm === 'pi_evolving' ? 0.8 : 0.5, mandatoryPassed: true })), modelCost: 2, computeCost: 2, elapsedSeconds: 20 });

test('paired schedule and bootstrap are deterministic and metrics use budget fractions', async () => {
  const first = await runBenchmark(config, fake), second = await runBenchmark(config, fake);
  assert.equal(first.manifestDigest, second.manifestDigest);
  assert.deepEqual(first.analysis, second.analysis);
  assert.equal(first.receipts.length, 24);
  const r = first.receipts.find(r => r.arm === 'pi_evolving')!;
  assert.equal(r.metrics.C, 0.2); assert.equal(r.metrics.T, 0.2); assert.equal(r.metrics.U, 0.76);
  assert.ok(Math.abs(first.analysis.aggregate.piLift.estimate - 0.3) < 1e-12);
  assert.equal(first.analysis.decisions.piImproves, null);
  assert.equal(first.analysis.decisions.piAtLeastReference, null);
  assert.ok(planSampleSize(first.receipts, 0.05).perFamily >= 2);
});

test('fresh fixtures and empty online state per arm, mandatory failures score zero', async () => {
  const seen = new Set<string>();
  const result = await runBenchmark(config, async input => {
    assert.equal(input.initialState, undefined);
    assert.equal(input.evolutionEnabled, input.arm.endsWith('_evolving'));
    const key = `${input.family}/${input.block}`;
    if (input.family === 'binary') { assert.ok(input.tasks[0].fixtures['FORMAT.txt']); delete input.tasks[0].fixtures['FORMAT.txt']; }
    seen.add(key);
    return { tasks: input.tasks.map(() => ({ score: 1, mandatoryPassed: false })), modelCost: 0, computeCost: 0, elapsedSeconds: 0 };
  });
  assert.equal(seen.size, 6); assert.ok(result.receipts.every(r => r.metrics.Q === 0));
});

test('transfer snapshots are cloned and evolution disabled', async () => {
  const transferStates = Object.fromEntries(FAMILIES.map(f => [f, Object.fromEntries(config.blocks.map(b => [b, Object.fromEntries(ARMS.map(a => [a, { count: b }]))]))]));
  const transferConfig = { ...config, split: 'transfer' as const, mode: 'transfer' as const, transferStates };
  await runBenchmark(transferConfig, async input => {
    assert.equal(input.evolutionEnabled, false);
    const state = input.initialState as { count: number }; assert.equal(state.count, input.block); state.count++;
    return fake(input);
  });
  assert.equal(transferStates.binary[1].pi_evolving.count, 1);
  const locked = prepareBenchmark(transferConfig).manifestDigest;
  transferStates.binary[1].pi_evolving.count++;
  await assert.rejects(runBenchmark({ ...transferConfig, expectedManifestDigest: locked }, fake), /digest/);
  await assert.rejects(runBenchmark({ ...transferConfig, transferStates: {} }, fake), /Missing transfer snapshot/);
});

test('incomplete pairs and invalid metrics are rejected', async () => {
  assert.throws(() => analyze([], 'seed', 100), /Incomplete/);
  await assert.rejects(runBenchmark(config, async () => ({ tasks: [], modelCost: 0, computeCost: 0, elapsedSeconds: 0 })), /one result per task/);
});


test('checkpoint lock resumes only a matching validated schedule prefix', async () => {
  const { manifestDigest } = prepareBenchmark(config);
  const checkpoint: import('./benchmark.ts').Receipt[] = [];
  await assert.rejects(runBenchmark({ ...config, expectedManifestDigest: manifestDigest, onReceipt: receipt => { checkpoint.push(receipt); if (checkpoint.length === 5) throw new Error('stop'); } }, fake), /stop/);
  let calls = 0;
  const resumed = await runBenchmark({ ...config, expectedManifestDigest: manifestDigest, resume: { manifestDigest, receipts: checkpoint } }, async input => { calls++; return fake(input); });
  assert.equal(calls, 19);
  assert.deepEqual(resumed.receipts, (await runBenchmark(config, fake)).receipts);
  await assert.rejects(runBenchmark({ ...config, seed: 'changed', expectedManifestDigest: manifestDigest, resume: { manifestDigest, receipts: checkpoint } }, fake), /digest/);
  await assert.rejects(runBenchmark({ ...config, resume: { manifestDigest, receipts: checkpoint } }, fake), /lock/);
  await assert.rejects(runBenchmark({ ...config, expectedManifestDigest: manifestDigest, resume: { manifestDigest, receipts: checkpoint.slice(1) } }, fake), /schedule prefix/);
});

test('efficacy decisions require a justified preregistered holdout sample', async () => {
  const preregistration = { minimumBlocksPerFamily: 3, sampleSizeJustification: 'Pilot variance and target effect require three blocks.' };
  const small = await runBenchmark({ ...config, split: 'holdout', preregistration }, fake);
  assert.equal(small.analysis.decisions.piImproves, null);
  const justified = await runBenchmark({ ...config, split: 'holdout', blocks: [1, 2, 3], preregistration }, fake);
  assert.equal(justified.analysis.decisions.piImproves, true);
  const pilot = await runBenchmark({ ...config, preregistration: { ...preregistration, minimumBlocksPerFamily: 2 } }, fake);
  assert.equal(pilot.analysis.decisions.piImproves, null);
  await assert.rejects(runBenchmark({ ...config, preregistration: { ...preregistration, sampleSizeJustification: ' ' } }, fake), /justification/);
});
