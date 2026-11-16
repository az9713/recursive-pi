import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkRpiSummaryFixture, isRpiSummaryTool } from '../eval/scripted.ts';
import { binaryTask } from '../eval/tasks.ts';
import { artifactDigest, digest } from '../src/supervisor/revisions/index.ts';
import { usageCost } from '../src/supervisor/run-task.ts';
import { runSequence } from '../src/supervisor/run-sequence.ts';

const [output, mode] = process.argv.slice(2);
if (!output || !['offline', 'live'].includes(mode)) throw new Error('Expected output directory and offline or live mode');
const root = resolve(output);
mkdirSync(root);
const key = process.env.GEMINI_API_KEY;
const previous = new URL('../.recursive-pi/gemini-transfer-live-02/', import.meta.url);
const archived = JSON.parse(readFileSync(existsSync(new URL('block-102-C-learn.json', previous)) ? new URL('block-102-C-learn.json', previous) : new URL('../evidence/rpi1-guided-run/archived-tool.json', import.meta.url), 'utf8'));
const { tool, artifacts } = archived.results[0].provisional;
const source = artifacts[tool.sourceDigest];
const stopAt = 2.70;
const priorUsd = existsSync(new URL('budget-stop.json', previous)) ? JSON.parse(readFileSync(new URL('budget-stop.json', previous), 'utf8')).recordedUsd : 0;
let usd = 0;
let unknownUsage = 0;
const clean = text => key ? text.replaceAll(key, '[credential]') : text;
const save = (file, value) => writeFileSync(join(root, file), clean(JSON.stringify(value, null, 2)) + '\n');
const full = result => result.completed && result.grade.mandatoryPassed && result.grade.score === 1;

async function run(stage, tasks, options) {
  const result = await runSequence({
    tasks, root: join(root, stage), arm: 'pi_frozen', ...options,
    model: () => ({ kind: 'live', provider: 'google', modelId: 'gemini-3.8-flash', apiKey: key }),
    trace(event, details) {
      appendFileSync(join(root, 'trace.jsonl'), clean(JSON.stringify({ stage, event, ...details })) + '\n');
      if (event !== 'task_end' && event !== 'reflection_end') return;
      const usage = details.usage ?? [];
      usd += usageCost(usage);
      unknownUsage += usage.length ? usage.filter(entry => !entry.cost?.total).length : 1;
      if (priorUsd + usd >= stopAt) {
        save('budget-stop.json', { ceilingUsd: 3, stopAt, priorUsd, newUsd: usd, unknownUsage, stage, taskId: details.taskId });
        throw new Error('Budget buffer reached');
      }
    },
  });
  save(`${stage}.json`, result);
  console.log(`${stage}: ${result.results.filter(full).length}/${tasks.length} full passes, $${result.modelCost.toFixed(4)}`);
  return result;
}

try {
  assert.equal(artifactDigest(source), tool.sourceDigest);
  assert.ok(isRpiSummaryTool(tool));
  assert.ok(isRpiSummaryTool({ ...tool, name: 'different_summary_name' }));
  assert.ok(!isRpiSummaryTool({ ...tool, parameters: { type: 'object', properties: { path: { type: 'string' } } } }));
  await checkRpiSummaryFixture(source);
  const broken = source.replace("if status_filter == 'settled' and status != 1:", "if status_filter == 'settled' and status != 0:");
  assert.notEqual(source, broken);
  await assert.rejects(() => checkRpiSummaryFixture(broken), { name: 'AssertionError' });
  save('offline.json', { archivedTool: tool.name, sourceDigest: tool.sourceDigest, archivedPass: true, brokenFilterRejected: true });
  console.log('The archived Gemini tool passed the independent oracle; a wrong settled filter failed.');

  if (mode === 'live') {
    if (!key) throw new Error('GEMINI_API_KEY is missing');
    if (priorUsd >= stopAt) throw new Error('Prior recorded usage exhausted the smoke-test budget');
    const discovery = binaryTask('dev', 301, 1);
    discovery.prompt += '\nThis same format recurs with different status filters. Use create_tool to build and call a reusable summary tool, then use its result for this report. Its JSON schema must advertise path as a string and an optional string status_filter with enum all, pending, settled and default behavior all when omitted. Return the report object, reject malformed RPI1 files, and write separate author tests. Choose a descriptive tool name.';
    discovery.revisionHint = 'If you admitted and used the summary tool and it solves the report, propose retaining it with retain_provisional.';
    const followup = binaryTask('dev', 302, 2);
    save('plan.json', { discovery: discovery.id, evaluationBlock: 301, followup: followup.id, priorUsd, stopAt,
      model: 'google/gemini-3.8-flash', guidance: discovery.prompt, reflectionGuidance: discovery.revisionHint });
    const learn = await run('learn', [discovery], { arm: 'pi_evolving', evaluationBlock: 301 });
    const promoted = learn.receipts.some(receipt => receipt.accepted === true);
    const retained = learn.finalBundle.manifest.tools.find(item => item.active && isRpiSummaryTool(item));
    const outcome = { discoveryFull: full(learn.results[0]), promoted, retained: retained?.name, reused: false };
    if (promoted && retained) {
      const baseline = await run('frozen-followup', [followup], {});
      const reuse = await run('learned-followup', [followup], { seed: learn.finalBundle, transfer: true });
      outcome.reused = reuse.results[0].generatedCalls.includes(retained.name) &&
        reuse.results[0].harness === digest(learn.finalBundle);
      outcome.followupFull = full(reuse.results[0]);
      outcome.baselineFull = full(baseline.results[0]);
      outcome.baselineUsd = baseline.modelCost;
      outcome.learnedUsd = reuse.modelCost;
    }
    save('decision.json', {
      ...outcome, passed: Boolean(outcome.discoveryFull && outcome.promoted && outcome.reused && outcome.followupFull),
      priorUsd, newUsd: usd, totalRecordedUsd: priorUsd + usd, unknownUsage,
    });
  }
} catch (error) {
  console.error(clean(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
