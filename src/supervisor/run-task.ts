import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { checkToolContract, DockerWorker, runAuthorTests, runHook } from '../../worker/index.ts';
import { deliverables, type Grade, type Snapshot, type Task } from '../../eval/tasks.ts';
import { gradeSnapshot } from '../../eval/grade.ts';
import { runPiSession, type PiOptions } from '../pi/adapter.ts';
import { applicableNotes, artifactDigest, applyProposal, digest, type Bundle, type Hook, type Operation, type Proposal, type Tool } from './revisions/index.ts';

export type Trace = (event: string, details?: Record<string, unknown>) => void;
export type Provisional = { tool: Tool; artifacts: Record<string, string> };
export type ModelFactory = (request: {
  phase: 'task' | 'reflection'; task: Task; bundle: Bundle; evolution: boolean;
  evidence?: RunResult; baseDigest?: string; replay?: boolean;
}) => PiOptions['model'];
export type RunResult = {
  runId: string; taskId: string; harness: string; grade: Grade; completed: boolean;
  elapsedMs: number; cost: number; usage: Record<string, unknown>[]; provisional?: Provisional;
  generatedCalls: string[]; hookMs: number; hookExecutions: number; snapshot?: string; error?: string; sessionId?: string;
};
export const initialBudget = { taskMs: 180_000, reflectionMs: 75_000, taskCost: 0.15, reflectionCost: 0.05, computeDollarsPerSecond: 0.00004 };
export const failedGrade: Grade = { score: 0, mandatoryPassed: false, passed: [], failed: ['submission'] };

const hookLimitMs = 10_000;
export const workerImage = (family: Task['family']) => family === 'browser' ? 'recursive-pi-web-worker:1' : 'recursive-pi-worker:1';

function errorText(error: unknown) { return error instanceof Error ? error.message : String(error); }
export function usageCost(usage: Record<string, unknown>[]): number {
  return usage.reduce((sum, item) => {
    const cost = (item.cost as { total?: unknown } | undefined)?.total;
    return sum + (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : 0);
  }, 0);
}
function snapshotId(snapshot: Snapshot): string {
  const files = Object.keys(snapshot).sort().map((path) => [path, createHash('sha256').update(snapshot[path]).digest('hex')]);
  return digest(files);
}
function findTool(bundle: Bundle, id: string): Tool {
  const tool = bundle.manifest.tools.find((candidate) => digest(candidate) === id);
  if (!tool) throw new Error('Tool declaration is unavailable');
  return tool;
}
export function runSource(source: string): string {
  return `${source}\n\nif __name__ == '__main__':\n    import json as _rp_json, sys as _rp_sys\n    print(_rp_json.dumps(run(_rp_json.load(_rp_sys.stdin)), allow_nan=False))\n`;
}
export function toolProgram(bundle: Bundle, tool: Tool): string {
  if (!tool.dependencies.length) return bundle.artifacts[tool.sourceDigest];
  const definitions = new Map<string, { name: string; source: string; dependencies: string[] }>();
  const visit = (id: string) => {
    if (definitions.has(id)) return;
    const dependency = findTool(bundle, id);
    dependency.dependencies.forEach(visit);
    definitions.set(id, { name: dependency.name, source: bundle.artifacts[dependency.sourceDigest], dependencies: dependency.dependencies });
  };
  tool.dependencies.forEach(visit);
  const payload = Buffer.from(JSON.stringify({ definitions: [...definitions], root: tool.dependencies })).toString('base64');
  return `import base64 as _rp_b64, json as _rp_deps_json\nfrom types import MappingProxyType as _rp_readonly\n_rp_deps = _rp_deps_json.loads(_rp_b64.b64decode('${payload}'))\n_rp_loaded = {}\ndef _rp_bind(ids):\n    return _rp_readonly({_rp_loaded[key][0]: _rp_loaded[key][1] for key in ids})\nfor _rp_id, _rp_entry in _rp_deps['definitions']:\n    _rp_ns = {'__name__': 'recursive_pi_dependency', 'RP_DEPENDENCIES': _rp_bind(_rp_entry['dependencies'])}\n    exec(_rp_entry['source'], _rp_ns)\n    _rp_loaded[_rp_id] = (_rp_entry['name'], _rp_ns['run'])\nRP_DEPENDENCIES = _rp_bind(_rp_deps['root'])\n\n${bundle.artifacts[tool.sourceDigest]}`;
}
export function parsePython(result: { ok: boolean; stdout?: string; stderr?: string; error?: string; truncated?: boolean }): unknown {
  if (!result.ok || result.truncated) throw new Error((result.error || result.stderr || 'Python execution failed').slice(0, 1400));
  return JSON.parse(result.stdout ?? '');
}
function pythonText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((line) => typeof line === 'string')) return value.join('\n');
  return '';
}
function resultFor(tool: Tool, value: unknown): unknown {
  if (tool.outputKind === 'json') return JSON.stringify(value);
  if (tool.outputKind === 'text') {
    if (typeof value !== 'string') throw new Error('Tool did not return text');
    return value;
  }
  const image = value as { mimeType?: unknown; data?: unknown } | null;
  if (!image || typeof image.data !== 'string' || image.data.length > 72000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data) || !['image/png', 'image/jpeg'].includes(String(image.mimeType))) throw new Error('Invalid image tool response');
  const bytes = Buffer.from(image.data, 'base64');
  const valid = image.mimeType === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : bytes.subarray(0, 3).equals(Buffer.from([255,216,255]));
  if (!valid) throw new Error('Invalid image file signature');
  return { content: [{ type: 'image', mimeType: image.mimeType, data: image.data }] };
}

async function invokeHook(bundle: Bundle, hook: Hook, task: Task, snapshot: Snapshot, trace: Trace, timeoutMs = hookLimitMs) {
  const tool = findTool(bundle, hook.toolDigest);
  const input = { ...hook.arguments, task: { id: task.id, family: task.family, inputFiles: Object.keys(task.fixtures).sort() }, outputs: task.outputs };
  const value = parsePython(await runHook(runSource(toolProgram(bundle, tool)), input, snapshot, { timeoutMs, image: workerImage(task.family) })) as { passed?: unknown; reason?: unknown } | null;
  if (hook.event === 'before_done' && (!value || typeof value.passed !== 'boolean')) throw new Error('Completion hook must return a boolean passed field');
  const passed = hook.event === 'session_start' || value?.passed === true;
  trace('hook_result', { id: hook.id, type: hook.event, passed });
  return { passed, reason: typeof value?.reason === 'string' ? value.reason.slice(0, 800) : 'Completion check failed', value };
}

export async function executeTask(options: {
  task: Task; bundle: Bundle; evolution: boolean; model: ModelFactory; root: string; trace: Trace;
  replay?: boolean; budget?: typeof initialBudget;
}): Promise<RunResult> {
  const { task, bundle, evolution, model, root, trace, replay } = options;
  const budget = options.budget ?? initialBudget;
  const runId = randomUUID();
  const harness = digest(bundle);
  const elapsed = performance.now();
  const generatedCalls: string[] = [];
  const runTrace: Trace = (event, details) => trace(event, { runId, taskId: task.id, replay: Boolean(replay), ...details });
  let grade = failedGrade, completed = false, provisional: Provisional | undefined;
  let hookMs = 0, hookExecutions = 0;
  let snapshot: string | undefined;
  let error: string | undefined;
  let sessionId: string | undefined;
  let toolAttempts = 0;
  const cached = new Map<string, { accepted: boolean; reason?: string }>();
  const usage: Record<string, unknown>[] = [];
  runTrace('task_start', { harness, evolution });
  const cwd = join(root, 'trusted-cwd');
  const agentDir = join(root, 'trusted-pi');
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agentDir, { recursive: true })]);
  const image = workerImage(task.family);
  const worker = await DockerWorker.create({ fixtures: task.fixtures, image });
  try {
    const startup = bundle.manifest.hooks.find((hook) => hook.family === task.family && hook.event === 'session_start');
    const beforeDone = bundle.manifest.hooks.find((hook) => hook.family === task.family && hook.event === 'before_done');
    let startupContext = '';
    if (startup) startupContext = '\nStartup hook output: ' + JSON.stringify((await invokeHook(bundle, startup, task, {}, runTrace)).value).slice(0, 1800);
    const notes = applicableNotes(bundle, task.family, new Date().toISOString());
    const initialTools = bundle.manifest.tools.filter((tool) => tool.active && tool.families.includes(task.family)).slice(0, 8)
      .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters, digest: digest(tool) }));
    const prompt = `${task.prompt}\nTask family: ${task.family}. Declared output files: ${task.outputs.join(', ')}. Finish is a tool action.\n${evolution ? 'If there is a costly recurring capability gap, you may create a tested reusable Python tool. Supply Python source declaring run(args) and a separate nonempty Python test string. It reads relative task files and returns JSON-serializable output. Generated tools are available after admission.' : ''}${startupContext}\n${notes.map((note) => `Operational lesson (${note.applicability}): ${note.text}`).join('\n')}`;
    const result = await runPiSession({
      cwd, agentDir, mode: 'task', evolution, prompt, initialTools,
      model: model({ phase: 'task', task, bundle, evolution, replay }),
      limits: { maxToolCalls: 50, maxWallMs: budget.taskMs, maxModelRequests: 32, maxCost: budget.taskCost, maxOutputChars: 96000 },
      onUsage: (entry) => usage.push(entry),
      onToolCall: (name) => runTrace('tool_call', { name }),
      callbacks: {
        shell: ({ command }) => worker.shell(command),
        readFile: async ({ path }) => Buffer.from(await worker.readFile(path)).toString('utf8'),
        writeFile: async ({ path, content }) => { await worker.writeFile(path, content); return { written: path }; },
        createTool: async ({ name, description, parameters, source: proposedSource, tests: proposedTests, outputKind, family, dependencies = [] }) => {
          if (provisional || ++toolAttempts > 2) return { result: { accepted: false, reason: 'Provisional tool budget exhausted' } };
          const source = pythonText(proposedSource), tests = pythonText(proposedTests);
          if (!source.trim() || !tests.trim() || family !== task.family) return { result: { accepted: false, reason: 'Provide Python source, separate tests, and the current task family' } };
          const replaces = initialTools.some((tool) => tool.name === name);
          if (initialTools.length >= 8) return { result: { accepted: false, reason: 'Active set at capacity' } };
          const dependencyTools = dependencies.map((dependency: string) => bundle.manifest.tools.find((tool) => tool.name === dependency && tool.families.includes(family)));
          if (dependencyTools.some((tool: Tool | undefined) => !tool || tool.name === name)) return { result: { accepted: false, reason: 'Dependency is outside this family or references the proposed tool' } };
          const tool: Tool = { name, description, parameters, entryPoint: 'run', outputKind, families: [family], sourceDigest: artifactDigest(source), testsDigest: artifactDigest(tests), dependencies: dependencyTools.map(digest), active: true };
          const artifacts = { [tool.sourceDigest]: source, [tool.testsDigest]: tests };
          try {
            const trialName = replaces ? `trial_${name.slice(0, 36)}_${digest(tool).slice(0, 6)}` : name;
            const trial = { ...bundle, artifacts: { ...bundle.artifacts, ...artifacts } };
            const program = toolProgram(trial, tool);
            applyProposal(bundle, { baseDigest: harness, family, evidenceRunIds: [runId], expectedBenefit: description, operations: [{ op: 'put', kind: 'tool', value: { ...tool, name: trialName } }], artifacts });
            const checked = await runAuthorTests(program, tests, {}, { image });
            if (!checked.ok || checked.truncated) throw new Error((checked.stderr || checked.error || 'Author test failed').slice(0, 1600));
            const contract = await checkToolContract(program, { image });
            if (!contract.ok) throw new Error((contract.stderr || contract.error || 'Independent runner contract failed').slice(0, 1600));
            provisional = { tool, artifacts };
            runTrace('provisional_tool_activated', { name, advertised: `rp_${trialName}`, digest: digest(tool) });
            return { result: { accepted: true, name: `rp_${trialName}` }, tool: { name: trialName, description, parameters, digest: digest(tool) } };
          } catch (failure) {
            const reason = errorText(failure);
            runTrace('provisional_tool_rejected', { name, reason });
            return { result: { accepted: false, reason } };
          }
        },
        executeGenerated: async ({ digest: id, args }) => {
          const local = provisional && digest(provisional.tool) === id ? provisional : undefined;
          const tool = local?.tool ?? findTool(bundle, id);
          const executionBundle = local ? { ...bundle, artifacts: { ...bundle.artifacts, ...local.artifacts } } : bundle;
          const value = resultFor(tool, parsePython(await worker.runPython(runSource(toolProgram(executionBundle, tool)), args)));
          generatedCalls.push(tool.name);
          runTrace('generated_tool_called', { name: tool.name, digest: id, provisional: Boolean(local) });
          return value;
        },
        requestFinish: async () => {
          const submitted = deliverables(task, await worker.snapshot());
          const id = snapshotId(submitted);
          const prior = cached.get(id);
          if (prior) { runTrace('finish_cache_hit', { snapshot: id, accepted: prior.accepted }); return prior; }
          if (beforeDone) {
            if (hookExecutions >= 2 || hookMs >= hookLimitMs) return { accepted: false, reason: 'Completion verification budget exhausted' };
            hookExecutions++;
            const startedAt = performance.now();
            let status;
            const snapshotTrace: Trace = (event, details) => runTrace(event, { ...details, snapshot: id });
            try { status = await invokeHook(bundle, beforeDone, task, submitted, snapshotTrace, Math.max(1, Math.floor(hookLimitMs - hookMs))); }
            catch (failure) { status = { passed: false, reason: errorText(failure) }; snapshotTrace('hook_error', { id: beforeDone.id, reason: status.reason }); }
            hookMs += performance.now() - startedAt;
            if (!status.passed || hookMs > hookLimitMs) {
              const verdict = { accepted: false, reason: hookMs > hookLimitMs ? 'Completion check exceeded its elapsed budget' : status.reason };
              cached.set(id, verdict);
              return verdict;
            }
          }
          // External grading consumes only the frozen, declared snapshot. Its result is withheld from the task session.
          grade = await gradeSnapshot(task, submitted);
          if (task.split === 'dev' && !replay) {
            const evidenceDir = join(root, 'deliverables', runId);
            await mkdir(evidenceDir, { recursive: true });
            await writeFile(join(evidenceDir, 'snapshot.json'), JSON.stringify(Object.fromEntries(
              Object.entries(submitted).map(([path, bytes]) => [path, Buffer.from(bytes).toString('base64')]),
            )) + '\n');
          }
          snapshot = id;
          completed = true;
          return { accepted: true, snapshot: id };
        },
      },
    });
    sessionId = result.sessionId;
    if (!result.completed && !completed) {
      const last = result.messages.at(-1);
      error = last?.role === 'assistant' && last.errorMessage ? last.errorMessage : 'No accepted submission';
    }
  } catch (failure) {
    error = errorText(failure);
    if (!completed) runTrace('task_exception', { error });
  } finally { await worker.dispose(); }
  const elapsedMs = performance.now() - elapsed;
  const cost = usageCost(usage) + elapsedMs * budget.computeDollarsPerSecond / 1000;
  const result = { runId, taskId: task.id, harness, grade, completed, elapsedMs, cost, usage, provisional, generatedCalls, hookMs, hookExecutions, snapshot, error, sessionId };
  runTrace('task_end', { harness, grade, completed, elapsedMs, cost, usage, generatedCalls, hookMs, hookExecutions, snapshot, error, sessionId });
  return result;
}

export async function reflect(options: { task: Task; bundle: Bundle; evidence: RunResult; root: string; model: ModelFactory; trace: Trace; budget?: typeof initialBudget }) {
  const { task, bundle, evidence, root, model, trace } = options;
  const budget = options.budget ?? initialBudget;
  const baseDigest = digest(bundle);
  const start = performance.now();
  const usage: Record<string, unknown>[] = [];
  let proposal: Proposal | undefined;
  const invocation = runPiSession({ cwd: join(root, 'trusted-cwd'), agentDir: join(root, 'trusted-pi'), mode: 'reflection', evolution: true,
    model: model({ phase: 'reflection', task, bundle, evolution: true, evidence, baseDigest }),
    prompt: `Reflect on the evidence and optionally propose one durable revision. You may abstain. Family: ${task.family}. Parent: ${baseDigest}. Evidence run ID: ${evidence.runId}. ` +
      `Feedback: ${task.split === 'holdout' || task.split === 'transfer' ? 'Hidden feedback is sealed for this split' : JSON.stringify(evidence.grade)}. Tools called: ${JSON.stringify(evidence.generatedCalls)}. ` +
      `Current declarations for your family: ${JSON.stringify({ tools: bundle.manifest.tools.filter((tool) => tool.families.includes(task.family)).map((tool) => ({ ...tool, declarationDigest: digest(tool) })), hooks: bundle.manifest.hooks.filter((hook) => hook.family === task.family), notes: applicableNotes(bundle, task.family, new Date().toISOString()) })}. ` +
      `Provisional declaration (null if absent): ${JSON.stringify(evidence.provisional ? { ...evidence.provisional.tool, declarationDigest: digest(evidence.provisional.tool) } : null)}. ` +
      'Use operations [{op:"put",kind:"tool"|"hook"|"note",value:declaration}] or [{op:"remove",kind:"tool"|"hook"|"note",id:name}]. ' +
      'For a hook use {id,event,family,toolDigest,inputScope,arguments}. Allowed pairs are session_start/task_metadata and before_done/artifact_snapshot. A before_done tool returns {passed:boolean,reason:string}. ' +
      'A note uses {id,family,text,sourceRunId,applicability,expiresAt} with a future ISO UTC date. Changes must be scoped to this family. A tool can use the currently admitted source/test digests. Use the supplied run ID as evidence. ' +
      'To retain the provisional tool, you may use {op:"retain_provisional"}. To retain it and bind it as a completion verifier, use {op:"retain_provisional",hookId:"your_hook_id"}. ' +
      (task.revisionHint ?? ''),
    limits: { maxToolCalls: 2, maxWallMs: budget.reflectionMs, maxModelRequests: 4, maxCost: budget.reflectionCost }, onUsage: (entry) => usage.push(entry),
    callbacks: { proposeRevision: (candidate) => {
      if (proposal) return { accepted: false, reason: 'Only one proposal per reflection' };
      if (candidate.family !== task.family || candidate.baseDigest !== baseDigest || candidate.evidenceRunIds.length !== 1 || candidate.evidenceRunIds[0] !== evidence.runId) return { accepted: false, reason: 'Invalid family, parent or evidence ID' };
      const artifacts = evidence.provisional?.artifacts ?? {};
      let operations: Operation[];
      try {
        operations = candidate.operations.flatMap((operation: Operation | { op: 'retain_provisional'; hookId?: string }) => {
          if (operation.op !== 'retain_provisional') return [operation];
          if (!evidence.provisional || Object.keys(operation).some((key) => key !== 'op' && key !== 'hookId')) throw new Error('No matching provisional declaration');
          const tool = evidence.provisional.tool;
          const staged: Operation[] = [{ op: 'put', kind: 'tool', value: tool }];
          if (operation.hookId) staged.push({ op: 'put', kind: 'hook', value: {
            id: operation.hookId, event: 'before_done', family: task.family, toolDigest: digest(tool), inputScope: 'artifact_snapshot', arguments: {},
          } });
          return staged;
        });
        applyProposal(bundle, { ...candidate, operations, artifacts });
      }
      catch (failure) { return { accepted: false, reason: errorText(failure) }; }
      proposal = { ...candidate, operations, artifacts };
      return { accepted: true, status: 'staged for independent review' };
    } },
  });
  let messages: Awaited<typeof invocation>['messages'] = [];
  let error: string | undefined;
  try { messages = (await invocation).messages; } catch (failure) { error = errorText(failure); proposal = undefined; }
  const elapsedMs = performance.now() - start;
  const cost = usageCost(usage) + elapsedMs * budget.computeDollarsPerSecond / 1000;
  const last = messages.at(-1);
  trace('reflection_end', { taskId: task.id, runId: evidence.runId, proposal: proposal ? { family: proposal.family, operations: proposal.operations, evidenceRunIds: proposal.evidenceRunIds } : null, elapsedMs, cost, usage, error: error ?? (last?.role === 'assistant' ? last.errorMessage : undefined) });
  return { proposal, elapsedMs, cost, modelCost: usageCost(usage) };
}
