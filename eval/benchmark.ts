import { createHash } from 'node:crypto';
import { sequence, type Family, type Split, type Task } from './tasks.ts';

export const ARMS = ['pe_frozen', 'pe_evolving', 'pi_frozen', 'pi_evolving'] as const;
export const FAMILIES: Family[] = ['binary', 'browser', 'mixed'];
export type Arm = typeof ARMS[number];
export type Budgets = { modelCost: number; computeCost: number; elapsedSeconds: number };
export type TaskResult = { score: number; mandatoryPassed: boolean };
export type RunnerResult = { tasks: TaskResult[]; modelCost: number; computeCost: number; elapsedSeconds: number; learnedState?: unknown; diagnostics?: unknown };
export type RunnerInput = { arm: Arm; family: Family; split: Split; block: number; tasks: Task[]; mode: 'online' | 'transfer'; evolutionEnabled: boolean; initialState: unknown };
export type RunSequence = (input: RunnerInput) => Promise<RunnerResult>;
export type Config = {
  seed: string; split: Split; blocks: number[]; budgets: Budgets;
  // Record all locked model, image, pricing, prompt, rerun, and policy settings here.
  manifest: Record<string, unknown>;
  bootstrapSamples?: number;
  mode?: 'online' | 'transfer';
  transferStates?: Partial<Record<Family, Partial<Record<number, Partial<Record<Arm, unknown>>>>>>;
  expectedManifestDigest?: string;
  resume?: { manifestDigest: string; receipts: Receipt[] };
  onReceipt?: (receipt: Receipt, manifestDigest: string) => void | Promise<void>;
  preregistration?: { minimumBlocksPerFamily: number; sampleSizeJustification: string }; 
};
export type Metrics = { Q: number; C: number; T: number; U: number; successRate: number; modelCost: number; computeCost: number; elapsedSeconds: number };
export type Receipt = { arm: Arm; family: Family; split: Split; block: number; taskIds: string[]; metrics: Metrics; tasks: TaskResult[]; diagnostics?: unknown; learnedState?: unknown };
export type Interval = { estimate: number; lower: number; upper: number };

function canonical(value: unknown): string {
  if (value === undefined) return 'null';
  if (value instanceof Uint8Array) return JSON.stringify(Buffer.from(value).toString('base64'));
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
function hash(value: unknown): string { return createHash('sha256').update(canonical(value)).digest('hex'); }
function random(seed: string): () => number {
  let i = 0;
  return () => createHash('sha256').update(`${seed}/${i++}`).digest().readUInt32BE(0) / 0x100000000;
}
function shuffle<T>(items: readonly T[], seed: string): T[] {
  const result = [...items], rand = random(seed);
  for (let i = result.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [result[i], result[j]] = [result[j], result[i]]; }
  return result;
}
function mean(values: number[]): number { return values.reduce((a, b) => a + b, 0) / values.length; }
function quantile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b), index = (sorted.length - 1) * p;
  return sorted[Math.floor(index)] + (sorted[Math.ceil(index)] - sorted[Math.floor(index)]) * (index % 1);
}
function interval(estimate: number, samples: number[]): Interval { return { estimate, lower: quantile(samples, 0.05), upper: quantile(samples, 0.95) }; }
function checkedResult(result: RunnerResult, taskCount: number, budgets: Budgets): Metrics {
  if (!Array.isArray(result.tasks) || result.tasks.length !== taskCount) throw new Error('Runner must return one result per task, including missing submissions.');
  for (const task of result.tasks) if (!Number.isFinite(task.score) || task.score < 0 || task.score > 1 || typeof task.mandatoryPassed !== 'boolean') throw new Error('Invalid task result');
  for (const value of [result.modelCost, result.computeCost, result.elapsedSeconds]) if (!Number.isFinite(value) || value < 0) throw new Error('Invalid metering');
  const Q = mean(result.tasks.map(t => t.mandatoryPassed ? t.score : 0));
  // Cost budget is the sum of the preregistered model and compute allocations.
  const C = (result.modelCost + result.computeCost) / (budgets.modelCost + budgets.computeCost);
  const T = result.elapsedSeconds / budgets.elapsedSeconds;
  return { Q, C, T, U: Q - 0.1 * C - 0.1 * T, successRate: mean(result.tasks.map(t => Number(t.mandatoryPassed))), modelCost: result.modelCost, computeCost: result.computeCost, elapsedSeconds: result.elapsedSeconds };
}

type Row = Record<Arm, Receipt>;
type Statistic = (row: Row) => number;
const statistics: Record<string, Statistic> = {
  piLift: r => r.pi_evolving.metrics.U - r.pi_frozen.metrics.U,
  referenceLift: r => r.pe_evolving.metrics.U - r.pe_frozen.metrics.U,
  differenceInLift: r => (r.pi_evolving.metrics.U - r.pi_frozen.metrics.U) - (r.pe_evolving.metrics.U - r.pe_frozen.metrics.U),
  qualityDifference: r => r.pi_evolving.metrics.Q - r.pe_evolving.metrics.Q,
};

/** Whole paired blocks are resampled independently within each family; families are equally weighted. Bounds are one-sided 95%. */
export function analyze(receipts: Receipt[], seed: string, samples = 5000) {
  if (!Number.isInteger(samples) || samples < 100) throw new Error('At least 100 bootstrap samples are required');
  const strata = FAMILIES.map(family => {
    const grouped = new Map<number, Partial<Row>>();
    for (const receipt of receipts.filter(r => r.family === family)) {
      const row = grouped.get(receipt.block) ?? {}; if (row[receipt.arm]) throw new Error('Duplicate arm in paired block');
      row[receipt.arm] = receipt; grouped.set(receipt.block, row);
    }
    const rows = [...grouped.values()];
    if (!rows.length || rows.some(r => ARMS.some(a => !r[a]))) throw new Error(`Incomplete paired blocks for ${family}`);
    return rows as Row[];
  });
  const stats: Record<string, Statistic> = { ...statistics };
  for (const arm of ARMS) for (const metric of ['Q', 'C', 'T', 'U', 'successRate', 'modelCost', 'computeCost', 'elapsedSeconds'] as const) stats[`${arm}.${metric}`] = r => r[arm].metrics[metric];
  const rand = random(seed), draws: Record<string, number[]> = Object.fromEntries(Object.keys(stats).map(k => [k, []]));
  for (let i = 0; i < samples; i++) {
    const resampled = strata.map(rows => rows.map(() => rows[Math.floor(rand() * rows.length)]));
    for (const [name, fn] of Object.entries(stats)) draws[name].push(mean(resampled.map(rows => mean(rows.map(fn)))));
  }
  const aggregate = Object.fromEntries(Object.entries(stats).map(([name, fn]) => [name, interval(mean(strata.map(rows => mean(rows.map(fn)))), draws[name])]));
  const byFamily = Object.fromEntries(FAMILIES.map((family, index) => {
    const rows = strata[index], familyRandom = random(`${seed}/${family}`), familyDraws: Record<string, number[]> = Object.fromEntries(Object.keys(stats).map(k => [k, []]));
    for (let i = 0; i < samples; i++) { const sampled = rows.map(() => rows[Math.floor(familyRandom() * rows.length)]); for (const [name, fn] of Object.entries(stats)) familyDraws[name].push(mean(sampled.map(fn))); }
    return [family, Object.fromEntries(Object.entries(stats).map(([name, fn]) => [name, interval(mean(rows.map(fn)), familyDraws[name])]))];
  }));
  return { aggregate, byFamily, decisions: { piImproves: aggregate.piLift.lower > 0, piAtLeastReference: aggregate.differenceInLift.lower >= 0 && aggregate.qualityDifference.lower >= -0.02 }, intervalMethod: 'one-sided 95% percentile, stratified paired whole-sequence bootstrap' };
}

/** Approximate balanced per-family sample size; pilot SD and normal approximation, not a guarantee of power. */
export function planSampleSize(receipts: Receipt[], minimumLiftDifference: number, qualityMargin = 0.02, power = 0.8) {
  if (!(minimumLiftDifference > 0 && qualityMargin > 0 && power === 0.8)) throw new Error('Positive margins and power 0.8 required');
  const variances = (fn: Statistic) => FAMILIES.map(family => {
    const blocks = [...new Set(receipts.filter(r => r.family === family).map(r => r.block))];
    if (blocks.length < 2) throw new Error('At least two pilot blocks per family required');
    const values = blocks.map(block => { const row = Object.fromEntries(receipts.filter(r => r.family === family && r.block === block).map(r => [r.arm, r])) as Row; if (ARMS.some(a => !row[a])) throw new Error('Incomplete pilot pair'); return fn(row); });
    const avg = mean(values); return values.reduce((sum, v) => sum + (v - avg) ** 2, 0) / (values.length - 1);
  });
  const liftVariances = variances(statistics.differenceInLift), qualityVariances = variances(statistics.qualityDifference);
  const required = (v: number[], margin: number) => Math.max(2, Math.ceil((1.644854 + 0.841621) ** 2 * v.reduce((a, b) => a + b, 0) / (9 * margin ** 2)));
  const lift = required(liftVariances, minimumLiftDifference), quality = required(qualityVariances, qualityMargin);
  return { liftVariances, qualityVariances, minimumLiftDifference, qualityMargin, power, perFamily: Math.max(lift, quality), liftPerFamily: lift, qualityPerFamily: quality, method: 'balanced strata, one-sided normal approximation; assumes quality difference at zero and independent paired sequences' };
}

function prepare(config: Config) {
  if (!config.seed || !config.blocks.length || new Set(config.blocks).size !== config.blocks.length || config.blocks.some(b => !Number.isInteger(b) || b < 0)) throw new Error('Provide a seed and unique nonnegative integer blocks');
  if ([config.budgets.modelCost, config.budgets.computeCost, config.budgets.elapsedSeconds].some(v => !Number.isFinite(v) || v <= 0)) throw new Error('Budgets must be finite and positive');
  const mode = config.mode ?? 'online';
  if (mode === 'transfer' && config.split !== 'transfer') throw new Error('Transfer requires the transfer split');
  if (mode === 'online' && config.split === 'transfer') throw new Error('Transfer split requires transfer mode');
  const prereg = config.preregistration;
  if (prereg && (!Number.isInteger(prereg.minimumBlocksPerFamily) || prereg.minimumBlocksPerFamily < 2 || !prereg.sampleSizeJustification?.trim())) throw new Error('Preregistration requires at least two blocks per family and a sample-size justification');
  const schedule = FAMILIES.flatMap(family => config.blocks.map(block => ({ family, block, tasks: sequence(config.split, family, block), order: shuffle(ARMS, `${config.seed}/${family}/${block}`) })));
  const snapshotHashes = mode === 'transfer' ? schedule.flatMap(({ family, block }) => ARMS.map(arm => {
    const state = config.transferStates?.[family]?.[block]?.[arm];
    if (state === undefined) throw new Error(`Missing transfer snapshot for ${family}/${block}/${arm}`);
    return { family, block, arm, digest: hash(state) };
  })) : undefined;
  const manifest = { version: 2, seed: config.seed, split: config.split, blocks: config.blocks, budgets: config.budgets, bootstrapSamples: config.bootstrapSamples ?? 5000, mode, settings: config.manifest, preregistration: prereg, snapshotHashes, tasks: schedule.map(({ family, block, tasks, order }) => ({ family, block, order, tasks: tasks.map(t => ({ id: t.id, prompt: t.prompt, fixtures: t.fixtures, outputs: t.outputs })) })) };
  return { mode, schedule, manifest, manifestDigest: hash(manifest) };
}

/** Prepare and persist this lock before execution; runtime callbacks and receipts are excluded. */
export function prepareBenchmark(config: Config) {
  const { manifest, manifestDigest } = prepare(config);
  return { manifest, manifestDigest };
}

export async function runBenchmark(config: Config, runSequence: RunSequence) {
  const { mode, schedule, manifest, manifestDigest } = prepare(config);
  if (config.expectedManifestDigest !== undefined && config.expectedManifestDigest !== manifestDigest) throw new Error('Manifest digest does not match lock');
  if (config.resume && (!config.expectedManifestDigest || config.resume.manifestDigest !== manifestDigest)) throw new Error('Resume requires the matching manifest lock and checkpoint digest');
  const jobs = schedule.flatMap(item => item.order.map(arm => ({ item, arm })));
  const receipts: Receipt[] = [];
  for (const [index, receipt] of (config.resume?.receipts ?? []).entries()) {
    const job = jobs[index];
    if (!job || receipt.arm !== job.arm || receipt.family !== job.item.family || receipt.block !== job.item.block || receipt.split !== config.split || canonical(receipt.taskIds) !== canonical(job.item.tasks.map(t => t.id))) throw new Error('Checkpoint receipts must match the schedule prefix');
    const metrics = checkedResult({ tasks: receipt.tasks, modelCost: receipt.metrics.modelCost, computeCost: receipt.metrics.computeCost, elapsedSeconds: receipt.metrics.elapsedSeconds }, job.item.tasks.length, config.budgets);
    if (canonical(metrics) !== canonical(receipt.metrics) || receipt.tasks.some(t => !t.mandatoryPassed && t.score !== 0)) throw new Error('Invalid checkpoint receipt metrics');
    receipts.push(structuredClone(receipt));
  }
  for (const { item, arm } of jobs.slice(receipts.length)) {
    const state = mode === 'transfer' ? config.transferStates?.[item.family]?.[item.block]?.[arm] : undefined;
    const result = await runSequence({ arm, family: item.family, split: config.split, block: item.block, tasks: sequence(config.split, item.family, item.block), mode, evolutionEnabled: mode === 'online' && arm.endsWith('_evolving'), initialState: state === undefined ? undefined : structuredClone(state) });
    const metrics = checkedResult(result, item.tasks.length, config.budgets);
    const receipt: Receipt = { arm, family: item.family, split: config.split, block: item.block, taskIds: item.tasks.map(t => t.id), metrics, tasks: result.tasks.map(t => ({ ...t, score: t.mandatoryPassed ? t.score : 0 })), diagnostics: result.diagnostics, learnedState: mode === 'online' ? result.learnedState : undefined };
    receipts.push(receipt);
    await config.onReceipt?.(structuredClone(receipt), manifestDigest);
  }
  const analysis = analyze(receipts, `${config.seed}/bootstrap`, config.bootstrapSamples);
  const claimEligible = (config.split === 'holdout' || config.split === 'transfer') && (!!config.preregistration && config.blocks.length >= config.preregistration.minimumBlocksPerFamily);
  const reportedAnalysis = { ...analysis, decisions: claimEligible ? analysis.decisions : { piImproves: null, piAtLeastReference: null }, claimEligible, claimSuppressionReason: claimEligible ? undefined : 'Efficacy decisions require a holdout or transfer run meeting a justified preregistered sample size.' };
  return { manifest, manifestDigest, receipts, analysis: reportedAnalysis, limitations: 'Runner and grader integrity, isolation, complete metering, preregistration and provider-failure handling are operator responsibilities. Scripted runs are wiring checks, not efficacy evidence.' };
}
