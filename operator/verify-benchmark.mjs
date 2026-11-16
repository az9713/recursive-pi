import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planSampleSize, prepareBenchmark, runBenchmark } from '../eval/benchmark.ts';

const args = process.argv.slice(2);
const usage = 'Usage: node operator/verify-benchmark.mjs RUN_DIRECTORY [LEARNED_REPORT] [--holdout-lock NEW_FILE]';
const lockFlag = args.indexOf('--holdout-lock');
let holdoutPath;
if (lockFlag !== -1) {
  holdoutPath = args[lockFlag + 1];
  if (!holdoutPath || holdoutPath.startsWith('--')) throw new Error(usage);
  args.splice(lockFlag, 2);
}
const [directory, learnedReport, ...extra] = args;
if (!directory || extra.length || args.some(arg => arg.startsWith('--'))) throw new Error(usage);
const root = resolve(directory);
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const persisted = value => JSON.parse(JSON.stringify(value));

const lock = json(join(root, 'manifest.json'));
const manifest = lock.manifest;
const expectedImplementation = manifest.settings.implementationDigest;
let implementationVerified = null;
if (expectedImplementation !== undefined) {
  const repository = fileURLToPath(new URL('..', import.meta.url));
  const implementationFiles = ['package-lock.json', ...['src', 'eval', 'worker'].flatMap(folder =>
    readdirSync(join(repository, folder), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /(?:Dockerfile(?:\.browser)?|\.(?:ts|py|mjs))$/.test(entry.name))
      .map(entry => relative(repository, join(entry.parentPath, entry.name)).replaceAll('\\', '/')))];
  const hash = createHash('sha256');
  for (const path of implementationFiles.sort()) hash.update(path + '\0').update(readFileSync(join(repository, path))).update('\0');
  assert.equal(hash.digest('hex'), expectedImplementation, 'Current implementation differs from the benchmark lock');
  implementationVerified = true;
}
const transfer = manifest.mode === 'transfer';
if (transfer && !learnedReport) throw new Error('Transfer verification needs the original report containing the matched learned states');
if (!transfer && learnedReport) throw new Error('Learned report is only required for transfer verification');

const receiptPath = join(root, 'receipts.jsonl');
const input = existsSync(receiptPath) ? readFileSync(receiptPath, 'utf8') : '';
const lastNewline = input.lastIndexOf('\n');
const records = input.slice(0, lastNewline + 1).split(/\r?\n/).filter(Boolean).map((line, index) => {
  try { return JSON.parse(line); }
  catch (error) { throw new Error(`Invalid receipt on line ${index + 1}`, { cause: error }); }
});
const pendingWrite = lastNewline + 1 < input.length;
const config = {
  seed: manifest.seed,
  split: manifest.split,
  mode: manifest.mode,
  blocks: manifest.blocks,
  budgets: manifest.budgets,
  manifest: manifest.settings,
  bootstrapSamples: manifest.bootstrapSamples,
  preregistration: manifest.preregistration,
  transferStates: transfer ? json(resolve(learnedReport)).learnedStates : undefined,
  expectedManifestDigest: lock.manifestDigest,
  resume: { manifestDigest: lock.manifestDigest, receipts: records },
};

const generated = prepareBenchmark(config);
assert.deepEqual(persisted(generated), lock, 'Saved lock differs from the manifest regenerated from the current fixture definitions');

// Validate the checkpoint through the real resume path. Abort at the first missing arm before any worker or model can run.
const stop = new Error('First missing arm');
let next = null;
let report;
try {
  report = await runBenchmark(config, input => {
    next = { family: input.family, block: input.block, arm: input.arm };
    throw stop;
  });
} catch (error) {
  if (error !== stop) throw error;
}

const reportPath = join(root, 'benchmark.json');
const reportExists = existsSync(reportPath);
let pilot;
if (reportExists) {
  assert.ok(report && !pendingWrite, 'A final report requires a complete receipt ledger');
  const learnedStates = {};
  for (const receipt of records) {
    if (receipt.learnedState) ((learnedStates[receipt.family] ??= {})[receipt.block] ??= {})[receipt.arm] = receipt.learnedState;
  }
  pilot = manifest.split === 'dev' && manifest.blocks.length >= 2 ? planSampleSize(records, 0.05) : undefined;
  assert.deepEqual(json(reportPath), persisted({ ...report, learnedStates, pilot }), 'Final report does not reproduce from the locked ledger');
}

const total = manifest.tasks.reduce((sum, block) => sum + block.order.length, 0);
let holdoutLock = null;
if (holdoutPath) {
  if (!pilot || records.length !== total) throw new Error('A verified, complete development pilot is required to write a holdout lock');
  if (pilot.perFamily > 500) throw new Error(`The pilot requires ${pilot.perFamily} blocks per family. The current runner supports at most 500.`);
  const preregistration = {
    minimumBlocksPerFamily: pilot.perFamily,
    sampleSizeJustification: `Pilot ${lock.manifestDigest} with ${manifest.blocks.length} paired blocks per family. Balanced one-sided normal approximation targeting a ${pilot.minimumLiftDifference} lift difference and ${pilot.qualityMargin} quality margin at ${pilot.power} power. Required blocks per family were ${pilot.liftPerFamily} for lift and ${pilot.qualityPerFamily} for quality.`,
  };
  const { manifestDigest } = prepareBenchmark({
    seed: manifest.seed, split: 'holdout', mode: 'online',
    blocks: Array.from({ length: pilot.perFamily }, (_, index) => index),
    budgets: manifest.budgets, manifest: manifest.settings, preregistration,
  });
  const output = resolve(holdoutPath);
  writeFileSync(output, JSON.stringify({ manifestDigest, preregistration, pilotManifestDigest: lock.manifestDigest }, null, 2) + '\n', { flag: 'wx' });
  holdoutLock = { file: output, manifestDigest, blocksPerFamily: pilot.perFamily, seed: manifest.seed };
}
const byFamily = Object.fromEntries([...new Set(manifest.tasks.map(block => block.family))].map(family => {
  const blocks = manifest.tasks.filter(block => block.family === family);
  const receipts = records.filter(receipt => receipt.family === family);
  const pairedBlocks = blocks.filter(block => receipts.filter(receipt => receipt.block === block.block).length === block.order.length);
  return [family, { receipts: receipts.length, pairedBlocks: pairedBlocks.length, plannedBlocks: blocks.length }];
}));
console.log(JSON.stringify({
  manifestDigest: lock.manifestDigest,
  implementationVerified,
  receiptPrefixVerified: true,
  receipts: records.length,
  total,
  byFamily,
  next,
  pendingWrite,
  reportVerified: reportExists,
  holdoutLock,
}, null, 2));
