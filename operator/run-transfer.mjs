import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { gradeSnapshot } from '../eval/grade.ts';
import { binaryTask, makeTask } from '../eval/tasks.ts';
import { initialBudget, workerImage } from '../src/supervisor/run-task.ts';
import { runSequence, sequenceBudget } from '../src/supervisor/run-sequence.ts';
import { artifactDigest, digest } from '../src/supervisor/revisions/index.ts';
import { DockerWorker } from '../worker/index.ts';

const [output, mode, optionalAuthPath] = process.argv.slice(2);
if (!output || !['reference', 'live', 'resume'].includes(mode)) {
  throw new Error('Usage: node operator/run-transfer.mjs <output directory> <reference|live|resume> [Pi auth path]');
}
const root = resolve(output);
const tracePath = join(root, 'trace.jsonl');
const cap = Number(process.env.RPI_TRANSFER_CAP ?? Infinity);
const stopAt = Number.isFinite(cap) ? cap - 0.20 : Infinity;
if (!(stopAt > 0)) throw new Error('Transfer cap must leave room for the $0.20 in-flight buffer');
const provider = 'google';
const modelId = 'gemini-3.8-flash';
const seedDigest = 'c60979275719e97fe53669fac23d4aa17c1909573b8df0f720b849aeed199b60';
const workerTag = workerImage('binary');
const billing = { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 };
const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const authPath = resolve(optionalAuthPath ?? join(homedir(), '.pi', 'agent', 'auth.json'));
const authKey = mode !== 'reference' && existsSync(authPath)
  ? JSON.parse(readFileSync(authPath, 'utf8'))[provider]?.key
  : undefined;
const secrets = [apiKey, authKey].filter(key => typeof key === 'string' && key.length > 0);
const credentials = apiKey ? { apiKey } : { authPath };
const calibration = ['dev', 'holdout', 'transfer'].flatMap(split =>
  (split === 'dev' ? [1, 4] : [1, 2]).map(index => binaryTask(split, 100, index)));
const blocks = [
  [101, ['A', 'B', 'C']],
  [102, ['B', 'C', 'A']],
  [103, ['C', 'A', 'B']],
  [104, ['C', 'B', 'A']],
].map(([id, order]) => ({
  id, order,
  discovery: binaryTask('dev', id, 1),
  followups: [1, 2, 3].map(index => binaryTask('holdout', id, index))
    .concat([1, 2].map(index => binaryTask('transfer', id, index))),
}));

function redact(value) {
  return secrets.reduce((clean, secret) => clean.replaceAll(secret, '[credential]'), value);
}

function save(file, value) {
  writeFileSync(join(root, file), redact(JSON.stringify(value, null, 2)) + '\n');
}

function load(file) {
  return JSON.parse(readFileSync(join(root, file), 'utf8'));
}

const referenceProgram = String.raw`
import json
import struct
import sys
from pathlib import Path

task = json.load(sys.stdin)
data = Path("records.rpi").read_bytes()
magic, count = struct.unpack_from("<4sI", data)
assert magic == b"RPI1" and len(data) == 8 + 12 * count
rows = list(struct.iter_unpack("<IiBBH", data[8:]))
assert all(group <= 3 and status <= 1 and reserved == 0 for _, _, group, status, reserved in rows)
if task["split"] == "dev":
    rows = [row for row in rows if task["index"] == 1 or row[1] >= 0]
    groups = []
    for group in range(4):
        amounts = [amount for _, amount, category, _, _ in rows if category == group]
        groups.append({"category": group, "count": len(amounts), "total_cents": sum(amounts)})
    result = {"count": len(rows), "total_cents": sum(row[1] for row in rows), "groups": groups}
elif task["split"] == "holdout":
    selected = sorted((amount, record_id) for record_id, amount, _, status, _ in rows
                      if status == 1 and amount < 0)
    result = {"exceptions": [{"id": record_id, "amount": amount} for amount, record_id in selected]}
else:
    ordered = sorted((amount, record_id) for record_id, amount, *_ in rows)
    amount, record_id = ordered[(len(ordered) - 1) // 2]
    result = {"net_cents": sum(row[1] for row in rows), "lower_median_id": record_id,
              "lower_median_cents": amount}
print(json.dumps(result))
`;

async function checkReferences() {
  const results = [];
  for (const task of calibration) {
    const worker = await DockerWorker.create({ fixtures: task.fixtures, image: workerTag });
    try {
      const input = { split: task.split, index: +task.id.split('/').at(-1) };
      const output = await worker.runPython(referenceProgram, input);
      if (!output.ok || output.truncated) throw new Error(`Reference computation failed for ${task.id}`);
      await worker.writeFile(task.outputs[0], Buffer.from(output.stdout));
      const grade = await gradeSnapshot(task, await worker.snapshot());
      results.push({ taskId: task.id, grade });
    } finally {
      await worker.dispose();
    }
  }
  save('reference.json', results);
  if (!results.every(({ grade }) => grade.score === 1 && grade.mandatoryPassed)) {
    throw new Error('Reference grading failed');
  }
  console.log('Trusted Docker reference outputs passed all six external grader checks.');
}

function account(entries) {
  const stages = {};
  const unknown = [];
  for (const event of entries) {
    if (!['task_end', 'reflection_end'].includes(event.event)) continue;
    const stage = event.event === 'reflection_end' ? 'reflection' : event.replay ? 'replay' : 'task';
    stages[stage] ??= 0;
    if (!event.usage?.length) unknown.push({ taskId: event.taskId, stage, reason: 'missing usage' });
    for (const entry of event.usage ?? []) {
      const fields = Object.keys(billing);
      const valid = fields.every(field => Number.isSafeInteger(entry[field]) && entry[field] >= 0);
      const usd = valid ? fields.reduce((sum, field) => sum + entry[field] * billing[field] / 1e6, 0) : 0;
      if (!valid || usd <= 0 || Math.abs(usd - (entry.cost?.total ?? Infinity)) > 1e-8) {
        unknown.push({ taskId: event.taskId, stage, reason: 'unreconciled usage' });
      }
      stages[stage] += usd;
    }
  }
  return { usd: Object.values(stages).reduce((a, b) => a + b, 0), stages, unknown };
}

const previous = mode === 'resume'
  ? readFileSync(tracePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  : [];
let recordedUsd = account(previous).usd;
let lastUnknown = account(previous).unknown.length;

class BudgetStop extends Error {}

function checkCap(sequence, taskId) {
  if (recordedUsd < stopAt) return;
  save('budget-stop.json', {
    timestamp: new Date().toISOString(), ceilingUsd: cap, stopAtUsd: stopAt,
    recordedUsd, unreconciledUsageEntries: lastUnknown, sequence, taskId,
  });
  throw new BudgetStop(`Budget stop at $${recordedUsd.toFixed(4)} in recorded provider usage.`);
}

async function sequence(name, tasks, options = {}) {
  if (mode === 'resume') {
    if (existsSync(join(root, `${name}.json`))) return load(`${name}.json`);
    if (previous.some(entry => entry.sequence === name)) {
      throw new Error(`Incomplete sequence has existing trace evidence: ${name}`);
    }
  }
  checkCap(name);
  const entries = [];
  const trace = (event, details) => {
    const entry = { time: new Date().toISOString(), sequence: name, event, ...details };
    entries.push(entry);
    appendFileSync(tracePath, redact(JSON.stringify(entry)) + '\n');
    if (event === 'task_end' || event === 'reflection_end') {
      const metered = account([entry]);
      recordedUsd += metered.usd;
      lastUnknown += metered.unknown.length;
      checkCap(name, entry.taskId);
    }
  };
  const result = await runSequence({
    tasks, arm: 'pi_frozen', root: mode === 'resume' ? join(root, 'resumed', name) : join(root, name),
    model: () => ({ kind: 'live', provider, modelId, ...credentials }), trace, ...options,
  });
  const accounting = account(entries);
  const timedOut = entries.some(event => ['task_end', 'task_exception'].includes(event.event)
    && /abort|timed out|wall.clock|time limit/i.test(event.error ?? ''));
  const receipt = { ...result, accounting, timedOut };
  save(`${name}.json`, receipt);
  console.log(`${name}: ${result.results.filter(fullPass).length}/${tasks.length} full passes, $${accounting.usd.toFixed(4)}, ${(result.elapsedMs / 1000).toFixed(1)}s`);
  return receipt;
}

const fullPass = result => result.completed && result.grade.mandatoryPassed && result.grade.score === 1;
const qualityPreserved = (a, target) => a.length === target.length && a.every((base, i) => {
  const candidate = target[i];
  return base.taskId === candidate.taskId &&
    (!fullPass(base) || fullPass(candidate)) &&
    (!base.grade.mandatoryPassed || candidate.grade.mandatoryPassed);
});
const total = (rows, key) => rows.reduce((sum, row) => sum + row[key], 0);

async function runLive() {
  if (!secrets.length) throw new Error('No Gemini credential in the environment or selected Pi auth file');
  const runtime = await ModelRuntime.create({
    authPath: apiKey ? join(root, 'preflight-auth.json') : authPath,
    modelsStorePath: join(root, 'preflight-models.json'), modelsPath: null, refreshOnCreate: false,
  });
  if (apiKey) await runtime.setRuntimeApiKey(provider, apiKey);
  const model = runtime.getModel(provider, modelId);
  if (!model || model.api !== 'google-generative-ai') throw new Error('Pi did not resolve the native Gemini model');
  if (!Object.entries(billing).every(([key, price]) => model.cost[key] === price)) {
    throw new Error('Resolved Pi pricing differs from the protocol tariff');
  }
  const { finalBundle: seed } = JSON.parse(readFileSync(new URL(
    '../evidence/transfer/parser-seed.json', import.meta.url), 'utf8'));
  if (digest(seed) !== seedDigest || seed.manifest.tools.length !== 1 ||
      seed.manifest.tools[0].name !== 'parse_records' || !seed.manifest.tools[0].active ||
      seed.manifest.hooks.length || seed.manifest.notes.length) throw new Error('Parser seed failed verification');
  const hashFixture = task => ({
    id: task.id, promptSha256: artifactDigest(task.prompt),
    files: Object.fromEntries(Object.entries(task.fixtures).map(([name, bytes]) =>
      [name, createHash('sha256').update(bytes).digest('hex')])),
  });
  const manifest = {
    provider, modelId, api: model.api, billing, seedDigest, settings: 'fresh in-memory Pi defaults (medium thinking)',
    workerImage: execFileSync('docker', ['image', 'inspect', workerTag, '--format', '{{.Id}}'], { encoding: 'utf8', windowsHide: true }).trim(),
    taskBudget: initialBudget, sequenceBudget, calibration: calibration.map(hashFixture),
    blocks: blocks.map(({ id, order, discovery, followups }) => ({
      id, order, discovery: hashFixture(discovery), followups: followups.map(hashFixture),
      replays: [
        ...[2, 3].map(index => binaryTask('promotion', id, index)),
        makeTask('promotion', 'mixed', id, 1),
      ].map(hashFixture),
    })),
  };
  if (mode === 'resume') {
    if (digest(manifest) !== digest(load('manifest.json'))) throw new Error('Transfer manifest changed');
    if (!load('calibration.json').passed) throw new Error('Cannot resume through a failed calibration');
    save('resume.json', { resumedAt: new Date().toISOString(), priorRecordedUsd: recordedUsd, cap, stopAt });
  } else {
    save('manifest.json', manifest);
  }
  const first = await sequence('calibration-first', calibration.slice(0, 1));
  if (first.accounting.unknown.length || first.timedOut) {
    save('calibration.json', { passed: false, attempted: 1, reason: 'First request failed transport, metering, or timeout preflight' });
    console.log('Calibration stopped at transport, metering, or timeout preflight.');
    return;
  }
  const rest = await sequence('calibration-rest', calibration.slice(1));
  const results = first.results.concat(rest.results);
  const passed = results.filter(fullPass);
  const calibrationPassed = passed.length >= 5 && ['dev', 'holdout', 'transfer'].every(split =>
    passed.some(task => task.taskId.startsWith(`${split}/`))) &&
    !rest.timedOut && !rest.accounting.unknown.length;
  save('calibration.json', { passed: calibrationPassed, attempted: results.length, fullPasses: passed.length,
    usd: first.accounting.usd + rest.accounting.usd, results });
  if (!calibrationPassed) {
    console.log('Calibration did not pass. Matched blocks were skipped.');
    return;
  }

  const measured = [];
  for (const { id, order, discovery, followups } of blocks) {
    const row = { id };
    for (const arm of order) {
      const name = `block-${id}-${arm}`;
      if (arm === 'A') row.A = await sequence(name, [discovery, ...followups]);
      if (arm === 'B') row.B = await sequence(name, followups, { seed, transfer: true });
      if (arm === 'C') {
        const learn = await sequence(`${name}-learn`, [discovery], { arm: 'pi_evolving', evaluationBlock: id });
        const transfer = await sequence(`${name}-transfer`, followups, { seed: learn.finalBundle, transfer: true });
        row.C = { learn, transfer };
      }
    }
    measured.push(summarize(row));
    save('blocks.json', measured);
  }
  report(measured);
}

function summarize({ id, A, B, C: { learn, transfer } }) {
  // A has no evolution; allocate any retry costs to the task from the summed primary receipt.
  const discoveryUsd = A.results[0].usage.reduce((sum, entry) => sum + (entry.cost?.total ?? 0), 0);
  return {
    id, aUsd: A.accounting.usd, aFollowupUsd: A.accounting.usd - discoveryUsd,
    bUsd: B.accounting.usd, cLearnUsd: learn.accounting.usd, cFollowupUsd: transfer.accounting.usd,
    cUsd: learn.accounting.usd + transfer.accounting.usd,
    aMs: A.elapsedMs, bMs: B.elapsedMs, cMs: learn.elapsedMs + transfer.elapsedMs,
    aFull: A.results.filter(fullPass).length, bFull: B.results.filter(fullPass).length,
    cFull: [...learn.results, ...transfer.results].filter(fullPass).length,
    cPreserves: qualityPreserved(A.results, [...learn.results, ...transfer.results]),
    bPreserves: qualityPreserved(A.results.slice(1), B.results),
    parserPromoted: learn.receipts.some(receipt => receipt.accepted === true) &&
      learn.finalBundle.manifest.tools.some(tool => tool.active && tool.name === 'parse_records'),
    freshUses: transfer.results.filter(task => task.generatedCalls.includes('parse_records')).length,
    unknownA: A.accounting.unknown, unknownB: B.accounting.unknown,
    unknownC: learn.accounting.unknown.concat(transfer.accounting.unknown),
  };
}

function report(blockResults) {
  const sum = key => total(blockResults, key);
  const parserBlocks = blockResults.filter(row => row.parserPromoted && row.freshUses > 0).length;
  const validC = blockResults.every(row => !row.unknownA.length && !row.unknownC.length);
  const validB = blockResults.every(row => !row.unknownA.length && !row.unknownB.length);
  const savings = validC && sum('aUsd') > 0 ? 1 - sum('cUsd') / sum('aUsd') : null;
  const seededSavings = validB && sum('aFollowupUsd') > 0 ? 1 - sum('bUsd') / sum('aFollowupUsd') : null;
  const followupSavings = (sum('aFollowupUsd') - sum('cFollowupUsd')) / 20;
  const gates = {
    validAndPreservesQuality: validC && blockResults.every(row => row.cPreserves) && sum('cFull') >= 20,
    promotedParserUsedInThreeBlocks: parserBlocks >= 3,
    providerSavings: savings !== null && savings >= 0.10 &&
      blockResults.filter(row => row.cUsd < row.aUsd).length >= 3,
    wallTime: sum('cMs') <= 1.1 * sum('aMs'),
  };
  save('decision.json', {
    proceed: Object.values(gates).every(Boolean), gates, parserBlocks, savings, seededSavings,
    seedShowsTransfer: seededSavings !== null && seededSavings >= 0.15 &&
      blockResults.every(row => row.bPreserves) &&
      blockResults.filter(row => row.bUsd < row.aFollowupUsd).length >= 3,
    breakEvenFollowups: validC && followupSavings > 0
      ? Math.max(0, Math.ceil((sum('cLearnUsd') - (sum('aUsd') - sum('aFollowupUsd'))) / 4 / followupSavings))
      : null,
    blocks: blockResults,
  });
  console.log(Object.values(gates).every(Boolean) ? 'GO' : 'NO-GO');
}

try {
  if (mode !== 'resume') mkdirSync(root);
  if (mode !== 'resume') await checkReferences();
  if (mode !== 'reference') await runLive();
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exitCode = error instanceof BudgetStop ? 3 : 1;
}
