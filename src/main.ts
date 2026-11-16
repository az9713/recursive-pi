import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, join, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { binaryTask, makeTask, type Family } from '../eval/tasks.ts';
import { runBenchmark, planSampleSize, prepareBenchmark, type Config, type Receipt } from '../eval/benchmark.ts';
import { scriptedModel } from '../eval/scripted.ts';
import { runSequence, sequenceBudget, type Arm } from './supervisor/run-sequence.ts';
import { initialBudget, type ModelFactory, type Trace } from './supervisor/run-task.ts';
import type { Bundle } from './supervisor/revisions/index.ts';

const [command, ...args] = process.argv.slice(2);
const flags = new Map<string, string>();
for (let index = 0; index < args.length; index += 2) {
  const key = args[index];
  const value = args[index + 1];
  if (!key.startsWith('--') || !value || value.startsWith('--') || flags.has(key)) throw new Error(`Expected one value for ${key}`);
  flags.set(key, value);
}
const usage = `Usage
  npm run demo
  npm run demo -- --provider ollama --model gemma4:e4b
  npm run benchmark -- --provider ollama --model gemma4:e4b --blocks 10 --split dev
  npm run benchmark -- --provider google --model <Gemini ID> --blocks <locked N> --split holdout --lock <lock.json>
  npm run benchmark -- --provider ollama --model gemma4:e4b --blocks 1 --split transfer --learned <benchmark.json>

Set GEMINI_API_KEY or GOOGLE_API_KEY for Google, or supply --auth-path for an existing trusted Pi credential file.
The offline demo is scripted and produces wiring evidence. Benchmark runs require a live provider.`;
const acceptedFlags = new Set(['--provider','--model','--auth-path','--out','--blocks','--split','--learned','--count','--seed','--prepare','--lock','--resume','--guided','--arm']);
for (const key of flags.keys()) if (!acceptedFlags.has(key)) throw new Error(`Unknown flag ${key}`);

function integer(key: string, fallback: number, minimum: number, maximum: number) {
  const raw = flags.get(key);
  const number = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(number) || number < minimum || number > maximum) throw new Error(`Invalid ${key}`);
  return number;
}
function modelFactory(): { model: ModelFactory; label: string; live: boolean } {
  const provider = flags.get('--provider');
  const modelId = flags.get('--model');
  const authPath = flags.get('--auth-path');
  if (!provider && !modelId && !authPath) return { model: scriptedModel, label: 'pi-faux-scripted', live: false };
  if (!provider || !modelId || !['ollama', 'google'].includes(provider)) throw new Error('Supply both --provider (ollama or google) and --model');
  const apiKey = provider === 'google' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : undefined;
  if (provider === 'google' && !apiKey && !authPath) throw new Error('Google requires GEMINI_API_KEY, GOOGLE_API_KEY, or --auth-path');
  return { model: () => ({ kind: 'live', provider, modelId, ...(apiKey ? { apiKey } : {}), ...(authPath ? { authPath: resolve(authPath) } : {}) }), label: `${provider}/${modelId}`, live: true };
}

async function benchmarkIdentity(label: string) {
  const repository = fileURLToPath(new URL('..', import.meta.url));
  const files = ['package-lock.json', ...['src','eval','worker'].flatMap((name) =>
    readdirSync(join(repository, name), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /(?:Dockerfile(?:\.browser)?|\.(?:ts|py|mjs))$/.test(entry.name))
      .map((entry) => relative(repository, join(entry.parentPath, entry.name)).replaceAll('\\', '/')))];
  const hash = createHash('sha256');
  for (const path of files.sort()) hash.update(path + '\0').update(readFileSync(join(repository, path))).update('\0');
  const images = Object.fromEntries(['recursive-pi-worker:1','recursive-pi-web-worker:1','recursive-pi-browser:1'].map((tag) =>
    [tag, execFileSync('docker', ['image','inspect','--format','{{.Id}}',tag], { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim()]));
  let localModelDigest: string | undefined;
  if (label.startsWith('ollama/')) {
    const response = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error('Could not inspect the loopback model inventory');
    const catalog = await response.json() as { models?: { name: string; digest: string }[] };
    localModelDigest = catalog.models?.find((entry) => entry.name === label.slice('ollama/'.length))?.digest;
    if (!localModelDigest) throw new Error('The selected Ollama model is absent');
  }
  return { implementationDigest: hash.digest('hex'), images, localModelDigest };
}

async function main() {
  if (!command || command === 'help' || command === '--help') { console.log(usage); return; }
  if (!['demo','benchmark','task'].includes(command)) throw new Error(`Unknown command ${command}`);
  const { model, label, live } = modelFactory();
  if (command === 'benchmark' && !live) throw new Error('Benchmark requires an explicit live model provider');
  const root = resolve(flags.get('--out') ?? join('.recursive-pi', `${command}-${new Date().toISOString().replaceAll(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`));
  mkdirSync(root, { recursive: true });
  const tracePath = join(root, 'trace.jsonl');
  const trace: Trace = (event, details) => {
    appendFileSync(tracePath, JSON.stringify({ timestamp: new Date().toISOString(), event, ...details }) + '\n');
    if (event === 'promotion') console.log(`promotion ${details?.taskId}: ${details?.accepted ? 'accepted' : 'rejected'} (${(details?.reasons as string[] | undefined)?.join(', ') || 'passed'})`);
    if (event === 'task_end' && details?.replay === false) console.log(`${details?.arm || ''} ${details?.taskId}: quality ${(details?.grade as { score: number })?.score.toFixed(3)}`);
  };
  trace('run_configuration', { command, model: label, live, budget: initialBudget });
  console.log(`Model ${label}\nEvidence ${root}`);
  if (command === 'demo' || command === 'task') {
    const count = command === 'task' ? 1 : integer('--count', 3, 1, 5);
    const guided = flags.get('--guided') === 'yes';
    if (guided && (!live || command !== 'demo')) throw new Error('The guided scenario is only for the live demo');
    const guides = [
      { prompt: 'Your first action should read FORMAT.txt. This export format recurs. Build and call a reusable tool named parse_records using create_tool, with args {path:string}. Its run(args) returns an array of {id,amount,category,status} objects. Use the standard library struct and signed cents. Author a separate Python test with a tiny test file. Call the tool against records.rpi, write the requested report, and submit.', revisionHint: 'If its admission succeeded, propose retaining parse_records with operations [{"op":"retain_provisional"}].' },
      { prompt: 'Use rp_parse_records if available. Create a reusable verify_report tool using create_tool. Its run(args) reads report.json and returns {passed:boolean,reason:string}, verifying that count and total_cents reconcile to the sums in groups. Author tests covering a valid and invalid report. Write the task report and submit.', revisionHint: 'If its admission succeeded, propose retaining verify_report and setting the completion hook with operations [{"op":"retain_provisional","hookId":"check_report"}].' },
    ];
    const tasks = Array.from({ length: count }, (_, index) => {
      const task = binaryTask('dev', 0, index + 1);
      const guide = guided ? guides[index] : undefined;
      return guide ? { ...task, prompt: `${task.prompt}\n${guide.prompt}`, revisionHint: guide.revisionHint } : task;
    });
    const arm = (flags.get('--arm') || (command === 'task' ? 'pi_frozen' : 'pi_evolving')) as Arm;
    if (!['pi_evolving','pi_frozen','pe_evolving','pe_frozen'].includes(arm)) throw new Error('Unknown evaluation arm');
    trace('demo_case', { guided, arm });
    const result = await runSequence({ tasks, arm, root: join(root, 'state'), model, trace });
    const summary = { live, guided, label, arm, quality: result.quality, elapsedMs: result.elapsedMs, cost: result.cost, receipts: result.receipts,
      tasks: result.results.map(({ provisional, ...run }) => ({ ...run, proposalTool: provisional?.tool.name })), manifest: result.finalBundle.manifest };
    writeFileSync(join(root, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log(`Completed ${result.results.filter((entry) => entry.completed).length}/${tasks.length} tasks. Quality ${result.quality.toFixed(3)}.`);
    if (result.results.some((entry) => !entry.completed)) process.exitCode = 1;
    if (!live && arm === 'pi_evolving' && command === 'demo' && count >= 3) {
      const accepted = result.receipts.filter((receipt) => receipt.accepted === true);
      const third = result.results[2];
      if (accepted.length < 2 || third.hookExecutions !== 2 || !third.generatedCalls.includes('parse_records') || third.grade.score !== 1) {
        process.exitCode = 1;
        console.error('The scripted recursion assertions did not pass; inspect trace.jsonl.');
      }
    }
    return;
  }

  const blocks = integer('--blocks', 10, 1, 500);
  const split = flags.get('--split') ?? 'dev';
  if (!['dev','holdout','transfer'].includes(split)) throw new Error('Benchmark split must be dev, holdout, or transfer');
  const seed = integer('--seed', 20261115, 1, 2147483647);
  const transfer = split === 'transfer';
  const learned = flags.get('--learned');
  if (transfer && !learned) throw new Error('Transfer requires --learned <benchmark.json>');
  const prior = learned ? JSON.parse(readFileSync(resolve(learned), 'utf8')) : undefined;
  const transferStates = transfer ? prior.learnedStates : undefined;
  const lockPath = flags.get('--lock');
  const lock = lockPath ? JSON.parse(readFileSync(resolve(lockPath), 'utf8')) : undefined;
  const receiptPath = join(root, 'receipts.jsonl');
  const resuming = flags.get('--resume') === 'yes';
  if (resuming && !flags.has('--out')) throw new Error('Resume requires the original --out directory');
  if (!resuming && existsSync(receiptPath)) throw new Error('Benchmark receipts already exist. Use --resume yes with the original arguments.');
  const previous = resuming ? JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) : undefined;
  const receipts: Receipt[] = resuming && existsSync(receiptPath)
    ? readFileSync(receiptPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
  const config: Config = {
    seed: String(seed), split: split as 'dev' | 'holdout' | 'transfer', blocks: Array.from({ length: blocks }, (_, index) => index),
    budgets: sequenceBudget,
    manifest: { model: label, ...await benchmarkIdentity(label), policies: ['pe-reference-v1','stage-b-v1'], taskBudget: initialBudget,
      grader: 'recursive-pi-fixtures-v2', concurrency: 1, timeoutDisposition: 'scored', providerFailureDisposition: 'one fresh retry for transient provider connection errors, both attempts metered' },
    mode: transfer ? 'transfer' as const : 'online' as const, transferStates,
    preregistration: lock?.preregistration,
    expectedManifestDigest: previous?.manifestDigest ?? lock?.manifestDigest,
    resume: previous ? { manifestDigest: previous.manifestDigest, receipts } : undefined,
    onReceipt: (receipt) => { appendFileSync(receiptPath, JSON.stringify(receipt) + '\n'); },
  };
  const prepared = prepareBenchmark(config);
  if (!resuming) writeFileSync(join(root, 'manifest.json'), JSON.stringify(prepared, null, 2) + '\n');
  if (flags.get('--prepare') === 'yes') { console.log(`Prepared manifest ${prepared.manifestDigest}.`); return; }
  if (split === 'holdout' && !lock?.manifestDigest) throw new Error('A holdout run requires a preregistered --lock with manifestDigest');
  const report = await runBenchmark(config, async (input) => {
    const statePath = join(root, `${input.family}-${input.block}-${input.arm}-${randomUUID().slice(0, 8)}`);
    const result = await runSequence({ tasks: input.tasks, arm: input.arm, root: statePath, model, trace, transfer, seed: input.initialState as Bundle | undefined, evaluationBlock: input.block });
    return { tasks: result.results.map((run) => ({ score: run.grade.score, mandatoryPassed: run.grade.mandatoryPassed && run.completed })),
      modelCost: result.modelCost, computeCost: result.computeCost, elapsedSeconds: result.elapsedMs / 1000,
      learnedState: result.finalBundle, diagnostics: { receipts: result.receipts, hookMs: result.results.map((run) => run.hookMs), generatedCalls: result.results.map((run) => run.generatedCalls) } };
  });
  const learnedStates: Partial<Record<Family, Record<number, Partial<Record<Arm, unknown>>>>> = {};
  for (const receipt of report.receipts) if (receipt.learnedState) ((learnedStates[receipt.family] ??= {})[receipt.block] ??= {})[receipt.arm] = receipt.learnedState;
  const pilot = split === 'dev' && blocks >= 2 ? planSampleSize(report.receipts, 0.05) : undefined;
  writeFileSync(join(root, 'benchmark.json'), JSON.stringify({ ...report, learnedStates, pilot }, null, 2) + '\n');
  console.log(`Benchmark report written to ${join(root, 'benchmark.json')}`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
