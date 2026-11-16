import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { makeTask, type Snapshot, type Task } from '../../eval/tasks.ts';
import { checkParserFixture, checkRpiSummaryFixture, isRpiSummaryTool, parserToolName } from '../../eval/scripted.ts';
import { checkToolContract, runAuthorTests, runHook } from '../../worker/index.ts';
import { applyProposal, digest, RevisionRegistry, type Bundle, type Proposal } from './revisions/index.ts';
import type { Evaluation, Policy, Replay } from './revisions/policy.ts';
import { executeTask, failedGrade, initialBudget, parsePython, reflect, runSource, toolProgram, usageCost, workerImage, type ModelFactory, type RunResult, type Trace } from './run-task.ts';

export type Arm = 'pe_frozen' | 'pe_evolving' | 'pi_frozen' | 'pi_evolving';
export const sequenceBudget = { modelCost: 10, computeCost: 1, elapsedSeconds: 3000 };
const policyFor = (arm: Arm): Policy => arm.startsWith('pe_') ? 'pe-reference-v1' : 'stage-b-v1';
const evolves = (arm: Arm) => arm.endsWith('_evolving');

async function toolEvidence(parent: Bundle, candidate: Bundle, task: Task, trace: Trace) {
  let authorTests = true;
  let runnerContract = true;
  const executable = (tool: Bundle['manifest']['tools'][number]) => digest([tool.sourceDigest, tool.testsDigest, tool.dependencies, tool.parameters, tool.outputKind]);
  const priorSource = new Set(parent.manifest.tools.map(executable));
  const newTools = candidate.manifest.tools.filter((tool) => !priorSource.has(executable(tool)));
  for (const tool of newTools) {
    const program = toolProgram(candidate, tool);
    const behavior = { image: workerImage(task.family) };
    const check = await runAuthorTests(program, candidate.artifacts[tool.testsDigest], {}, behavior);
    const good = check.ok && !check.truncated;
    const contract = await checkToolContract(program, behavior);
    authorTests &&= good;
    runnerContract &&= contract.ok && !contract.truncated;
    trace('promotion_tool_checks', { taskId: task.id, tool: tool.name, authorTests: good, runnerContract: contract.ok });
  }
  return { authorTests, runnerContract, newTools };
}

async function hookOracle(parent: Bundle, candidate: Bundle, task: Task, trace: Trace): Promise<boolean> {
  const unchanged = new Set(parent.manifest.hooks.map(digest));
  const changed = candidate.manifest.hooks.filter((hook) => !unchanged.has(digest(hook)));
  for (const hook of changed) {
    const tool = candidate.manifest.tools.find((entry) => digest(entry) === hook.toolDigest)!;
    const source = runSource(toolProgram(candidate, tool));
    const execution = { image: workerImage(task.family), timeoutMs: 10000 };
    const args = { ...hook.arguments, task: { id: 'operator-hook-fixture', family: task.family }, outputs: task.outputs };
    try {
      if (hook.event === 'session_start') {
        parsePython(await runHook(source, args, {}, execution));
      } else if (task.family === 'binary') {
        const good = { count: 1, total_cents: -51, groups: Array.from({ length: 4 }, (_, category) => ({ category, count: category === 1 ? 1 : 0, total_cents: category === 1 ? -51 : 0 })) };
        const cases: [Snapshot, boolean][] = [
          [{ 'report.json': Buffer.from(JSON.stringify(good)) }, true],
          [{ 'report.json': Buffer.from(JSON.stringify({ ...good, total_cents: 42 })) }, false],
        ];
        for (const [snapshot, expected] of cases) {
          const result = parsePython(await runHook(source, args, snapshot, execution)) as { passed?: boolean } | null;
          if (result?.passed !== expected) throw new Error('Hook disagreed with the independent positive or negative contract fixture');
        }
      } else {
        // Other completion predicates require an operator-provided positive and negative oracle.
        throw new Error('No independent completion oracle for this family');
      }
      trace('hook_contract_check', { taskId: task.id, hook: hook.id, passed: true });
    } catch (failure) {
      trace('hook_contract_check', { taskId: task.id, hook: hook.id, passed: false, reason: String(failure) });
      return false;
    }
  }
  return true;
}

export async function runSequence(options: {
  tasks: Task[]; arm: Arm; root: string; model: ModelFactory; trace: Trace;
  seed?: Bundle; transfer?: boolean; evaluationBlock?: number; budget?: typeof initialBudget;
  sequenceLimits?: typeof sequenceBudget;
}) {
  const { tasks, arm, root, model, seed, transfer } = options;
  const budget = options.budget ?? initialBudget;
  const evolution = !transfer && evolves(arm);
  const policy = policyFor(arm);
  const trace: Trace = (event, details) => options.trace(event, { arm, ...details });
  const elapsed = performance.now();
  await mkdir(root, { recursive: true });
  const registry = new RevisionRegistry(join(root, 'registry'));
  const results: RunResult[] = [];
  let evaluationSize = 0;
  let modelCost = 0;
  const promotions: { digest: string; parent: string; family: string; observed: number }[] = [];
  const ceilings = options.sequenceLimits ?? sequenceBudget;
  const remaining = () => {
    const usedMs = performance.now() - elapsed;
    return {
      ms: Math.floor(Math.min(ceilings.elapsedSeconds * 1000 - usedMs, 1000 * ceilings.computeCost / budget.computeDollarsPerSecond - usedMs)),
      providerCost: ceilings.modelCost - modelCost,
    };
  };
  const providerTransient = (message: string | undefined) => Boolean(message && /ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|HTTP (?:502|503|504)\b/i.test(message));
  const run = async (task: Task, bundle: Bundle, allowEvolution: boolean, replay = false): Promise<RunResult> => {
    const left = remaining();
    if (left.ms < 1 || left.providerCost <= 0) {
      const result = { runId: randomUUID(), taskId: task.id, harness: digest(bundle), grade: failedGrade, completed: false,
        elapsedMs: 0, cost: 0, usage: [], generatedCalls: [], hookMs: 0, hookExecutions: 0, error: 'Sequence budget exhausted' };
      trace('task_end', { ...result, replay });
      return result;
    }
    const result = await executeTask({ task, bundle, evolution: allowEvolution, model, root, trace, replay,
      budget: { ...budget, taskMs: Math.min(budget.taskMs, left.ms), taskCost: Math.min(budget.taskCost, left.providerCost) } });
    modelCost += usageCost(result.usage);
    if (!result.completed && providerTransient(result.error)) {
      const retry = remaining();
      if (retry.ms > 0 && retry.providerCost > 0) {
        trace('provider_retry', { taskId: task.id, failedRunId: result.runId, reason: result.error });
        const second = await executeTask({ task, bundle, evolution: allowEvolution, model, root, trace, replay,
          budget: { ...budget, taskMs: Math.min(budget.taskMs, retry.ms), taskCost: Math.min(budget.taskCost, retry.providerCost) } });
        modelCost += usageCost(second.usage);
        return { ...second, elapsedMs: result.elapsedMs + second.elapsedMs, cost: result.cost + second.cost, usage: [...result.usage, ...second.usage] };
      }
    }
    return result;
  };
  try {
    registry.initialize();
    trace('sequence_start', { policy, transfer: Boolean(transfer), tasks: tasks.map((task) => task.id), seed: digest(seed ?? registry.active().bundle) });

    async function evaluate(parent: Bundle, candidate: Bundle, proposal: Proposal, task: Task): Promise<Evaluation> {
      const start = performance.now();
      const evidence = await toolEvidence(parent, candidate, task, trace);
      let evaluationCost = 0;
      const replays: Replay[] = [];
      if (policy === 'pe-reference-v1' || !evidence.authorTests || !evidence.runnerContract) {
        return { authorTests: evidence.authorTests, runnerContract: evidence.runnerContract, independentBehavior: false, mandatoryChecks: evidence.authorTests && evidence.runnerContract, replays, evaluationCost: (performance.now() - start) * budget.computeDollarsPerSecond / 1000 };
      }
      if (!await hookOracle(parent, candidate, task, trace)) {
        return { authorTests: true, runnerContract: true, independentBehavior: false, mandatoryChecks: false, replays, evaluationCost: (performance.now() - start) * budget.computeDollarsPerSecond / 1000 };
      }
      const hookDeclarations = new Set(candidate.manifest.hooks.map((hook) => hook.toolDigest));
      const summaryTools = task.family === 'binary' ? evidence.newTools.filter(isRpiSummaryTool) : [];
      for (const tool of evidence.newTools) {
        try {
          if (summaryTools.includes(tool)) await checkRpiSummaryFixture(toolProgram(candidate, tool));
          else if (tool.name === parserToolName && task.family === 'binary') await checkParserFixture(toolProgram(candidate, tool));
          else if (!hookDeclarations.has(digest(tool))) throw new Error('No independent behavioral oracle for this declaration');
          trace('tool_contract_check', { taskId: task.id, tool: tool.name, passed: true });
        } catch (failure) {
          trace('tool_contract_check', { taskId: task.id, tool: tool.name, passed: false, reason: String(failure) });
          return { authorTests: true, runnerContract: true, independentBehavior: false, mandatoryChecks: false, replays, evaluationCost: (performance.now() - start) * budget.computeDollarsPerSecond / 1000 };
        }
      }
      evaluationCost += (performance.now() - start) * budget.computeDollarsPerSecond / 1000;
      const block = (options.evaluationBlock ?? 0) + (task.split === 'holdout' ? 20000 : 0);
      const caseNumber = 2 + evaluationSize++ * 2;
      const guardFamily = task.family === 'mixed' ? 'binary' : 'mixed';
      // The summary contract covers status-filtered reports. Reserved dev IDs keep
      // these two replay fixtures distinct from discovery and the legacy replay set.
      const targets = summaryTools.length
        ? [2, 3].map(index => makeTask('dev', 'binary', block * 1000 + caseNumber, index))
        : [caseNumber, caseNumber + 1].map(index => makeTask('promotion', task.family, block, index));
      const cases = [...targets, makeTask('promotion', guardFamily, block, 1)];
      const called = new Set<string>();
      let mandatoryChecks = true;
      for (const [index, fixture] of cases.entries()) {
        const [first, second] = (index + block) % 2 === 0 ? [parent, candidate] : [candidate, parent];
        const firstResult = await run(fixture, first, false, true);
        const secondResult = await run(fixture, second, false, true);
        const [incumbent, proposed] = first === parent ? [firstResult, secondResult] : [secondResult, firstResult];
        evaluationCost += incumbent.cost + proposed.cost;
        proposed.generatedCalls.forEach((name) => called.add(name));
        mandatoryChecks &&= proposed.grade.mandatoryPassed;
        replays.push({ role: index < 2 ? 'target' : 'guard', candidateQuality: proposed.grade.score, incumbentQuality: incumbent.grade.score, candidateCost: proposed.cost, incumbentCost: incumbent.cost, withinBudget: Math.max(proposed.elapsedMs, incumbent.elapsedMs) <= budget.taskMs && Math.max(proposed.cost, incumbent.cost) <= budget.taskCost });
      }
      const hookTools = new Set(candidate.manifest.hooks.map((hook) => hook.toolDigest));
      const demonstrated = evidence.newTools.every((tool) => called.has(tool.name) || hookTools.has(digest(tool)));
      trace('candidate_replays', { taskId: task.id, parent: proposal.baseDigest, candidate: digest(candidate), demonstrated, replays });
      return { authorTests: true, runnerContract: true, independentBehavior: demonstrated, mandatoryChecks, replays, evaluationCost };
    }

    for (const task of tasks) {
      const pinned = seed && transfer ? { digest: digest(seed), bundle: seed } : registry.active();
      const result = await run(task, pinned.bundle, evolution);
      results.push(result);
      let rolledBack = false;
      for (const promotion of promotions.filter((entry) => entry.family === task.family && entry.observed < 3)) {
        promotion.observed++;
        if (task.split !== 'holdout' && !result.grade.mandatoryPassed) {
          const incumbent = await run(task, registry.load(promotion.parent), false, true);
          const candidate = await run(task, registry.load(promotion.digest), false, true);
          if (incumbent.grade.mandatoryPassed && !candidate.grade.mandatoryPassed) {
            trace('rollback', registry.rollback(pinned.digest, promotion.parent, 'Mandatory regression reproduced on candidate and absent on parent'));
            promotions.splice(promotions.indexOf(promotion));
            rolledBack = true;
            break;
          }
        }
      }
      const left = remaining();
      if (!evolution || rolledBack || left.ms < 1 || left.providerCost <= 0) continue;
      const reflection = await reflect({ task, bundle: pinned.bundle, evidence: result, root, model, trace,
        budget: { ...budget, reflectionMs: Math.min(budget.reflectionMs, left.ms), reflectionCost: Math.min(budget.reflectionCost, left.providerCost) } });
      modelCost += reflection.modelCost;
      if (!reflection.proposal) continue;
      const candidate = applyProposal(pinned.bundle, reflection.proposal);
      const assessment = await evaluate(pinned.bundle, candidate, reflection.proposal, task);
      const receipt = registry.commit(reflection.proposal, policy, assessment);
      trace('promotion', { ...receipt, taskId: task.id, runId: result.runId, operations: reflection.proposal.operations });
      if (receipt.accepted === true && typeof receipt.activeAfter === 'string' && receipt.activeAfter !== pinned.digest) promotions.push({ digest: receipt.activeAfter, parent: pinned.digest, family: task.family, observed: 0 });
    }
    const finalBundle = transfer && seed ? seed : registry.active().bundle;
    const elapsedMs = performance.now() - elapsed;
    const computeCost = elapsedMs * budget.computeDollarsPerSecond / 1000;
    const cost = modelCost + computeCost;
    const quality = results.reduce((total, run) => total + run.grade.score, 0) / Math.max(results.length, 1);
    trace('sequence_end', { policy, quality, cost, elapsedMs, final: digest(finalBundle), jobs: results.length });
    return { quality, cost, modelCost, computeCost, elapsedMs, finalBundle, results, receipts: registry.receipts() };
  } finally { registry.close(); }
}
