import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

// Run against a completed offline demo: node eval/runtime-verification.mjs <demo-directory>
const directory = process.argv[2];
if (!directory) throw new Error('Supply a completed demo evidence directory');
const events = readFileSync(join(directory, 'trace.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
const summary = JSON.parse(readFileSync(join(directory, 'summary.json'), 'utf8'));
const config = events.find((e) => e.event === 'run_configuration');
assert.equal(config?.command, 'demo');
assert.equal(config.live, false, 'This verifier checks the scripted wiring demo');
const starts = events.filter((e) => e.event === 'task_start');
assert.equal(new Set(starts.map((e) => e.runId)).size, starts.length, 'Each task and replay needs a distinct run ID');
const ends = events.filter((e) => e.event === 'task_end');
assert.equal(ends.length, starts.length, 'Every started task must end');
const sessionIds = starts.map((start) => {
  const matches = ends.filter((end) => end.runId === start.runId);
  assert.equal(matches.length, 1, 'Every run must have exactly one task_end');
  const id = matches[0].sessionId;
  assert.ok(typeof id === 'string' && id.trim(), 'Every task must report its actual Pi session ID');
  return id;
});
assert.equal(new Set(sessionIds).size, sessionIds.length, 'Task and replay Pi session IDs must be distinct');
const main = starts.filter((e) => !e.replay);
assert.ok(main.length >= 3, 'Expected three non-replay tasks');
const forRun = (run) => events.filter((e) => e.runId === run.runId);
const position = (list, event, predicate = () => true) => list.findIndex((e) => e.event === event && predicate(e));
const first = forRun(main[0]);
const rejected = position(first, 'provisional_tool_rejected', (e) => e.name === 'parse_records');
const activated = position(first, 'provisional_tool_activated', (e) => e.name === 'parse_records');
const used = position(first, 'generated_tool_called', (e) => e.name === 'parse_records' && e.provisional === true);
assert.ok(rejected >= 0 && rejected < activated && activated < used, 'Rejected parser must be corrected, activated, and used in the first task');
assert.equal(first[activated].digest, first[used].digest);
const promotions = events.filter((e) => e.event === 'promotion' && e.accepted);
assert.ok(promotions.length >= 2, 'Expected two accepted promotions');
for (const [i, promotion] of promotions.slice(0, 2).entries()) {
  assert.equal(promotion.parent, main[i].harness, 'Promotion parent must match the task harness');
  assert.equal(promotion.incumbent, promotion.parent, 'Promotion must compare against current head');
  assert.equal(promotion.candidate, promotion.activeAfter, 'Accepted candidate must become active');
  assert.equal(main[i + 1].harness, promotion.activeAfter, 'Next task must use the promoted head');
}
const third = forRun(main[2]);
const failedHook = position(third, 'hook_result', (e) => e.type === 'before_done' && e.passed === false);
const cached = position(third, 'finish_cache_hit', (e) => e.accepted === false);
const passedHook = position(third, 'hook_result', (e) => e.type === 'before_done' && e.passed === true);
const end = third.find((e) => e.event === 'task_end');
assert.ok(failedHook >= 0 && failedHook < cached && cached < passedHook, 'Expected rejection, cached repeat, then successful hook');
assert.equal(end?.hookExecutions, 2, 'Cached repeat must not execute the hook');
assert.ok(third[failedHook].snapshot, 'Rejected hook must identify its snapshot');
assert.equal(third[failedHook].snapshot, third[cached].snapshot, 'Cache hit must refer to the rejected hook snapshot');
assert.equal(third[passedHook].snapshot, end.snapshot, 'Passing hook and graded submission must refer to the same snapshot');
assert.ok(end.snapshot && third[cached].snapshot !== end.snapshot, 'Successful submission must use a changed snapshot');
assert.ok(end.completed && end.grade?.mandatoryPassed && end.grade.score === 1, 'Changed snapshot must receive a passing external grade');
assert.ok(end.generatedCalls.includes('parse_records'));
assert.equal(summary.tasks[2].snapshot, end.snapshot, 'Summary and trace must agree on graded snapshot');
assert.equal(summary.tasks[2].grade.score, end.grade.score);
let snapshotsChecked = 0;
for (const run of main) {
  const result = ends.find((item) => item.runId === run.runId);
  const path = join(directory, 'state', 'deliverables', run.runId, 'snapshot.json');
  if (!existsSync(path)) continue;
  const files = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(files && typeof files === 'object' && !Array.isArray(files), 'Snapshot must be a file-to-base64 map');
  const entries = Object.keys(files).sort().map((name) => {
    const encoded = files[name];
    assert.ok(typeof encoded === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded), 'Snapshot content must be canonical base64');
    const bytes = Buffer.from(encoded, 'base64');
    assert.equal(bytes.toString('base64'), encoded, 'Snapshot base64 must round-trip');
    return [name, createHash('sha256').update(bytes).digest('hex')];
  });
  const hash = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  assert.equal(hash, result.snapshot, 'Saved snapshot bytes must match the recorded snapshot digest');
  snapshotsChecked++;
}
console.log(`Scripted demo trace verified: rejection, activation and use; two linked promotions; distinct actual Pi session IDs; cached rejection and changed, passing submission; ${snapshotsChecked} saved snapshot(s) matched their digests.`);
console.log('This is scripted wiring evidence, not a model-performance benchmark.');
