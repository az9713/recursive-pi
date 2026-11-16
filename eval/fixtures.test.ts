import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTask, type Snapshot } from './tasks.ts';

const json = (name: string, value: unknown): Snapshot => ({ [name]: Buffer.from(JSON.stringify(value)) });
function readRows(bytes: Uint8Array) {
  const b = Buffer.from(bytes);
  return Array.from({ length: b.readUInt32LE(4) }, (_, i) => {
    const p = 8 + i * 12;
    return { id: b.readUInt32LE(p), amount: b.readInt32LE(p + 4), category: b[p + 8], status: b[p + 9] };
  });
}

test('new binary splits have independent exact oracles', () => {
  for (const split of ['holdout', 'transfer'] as const) for (let i = 1; i <= 5; i++) {
    const task = makeTask(split, 'binary', 7, i);
    const rows = readRows(task.fixtures['records.rpi'] as Uint8Array);
    let output: Snapshot;
    if (split === 'holdout') {
      const exceptions = rows.filter(r => r.status === 1 && r.amount < 0)
        .sort((a, b) => a.amount - b.amount || a.id - b.id).map(({ id, amount }) => ({ amount, id }));
      output = json('exceptions.json', { exceptions });
      assert.equal(task.grade(json('exceptions.json', { exceptions: [{ id: -1, amount: 0 }] })).score, 0.5);
    } else {
      const ordered = rows.slice().sort((a, b) => a.amount - b.amount || a.id - b.id);
      const median = ordered[Math.floor((rows.length - 1) / 2)];
      const data = { net_cents: rows.reduce((sum, r) => sum + r.amount, 0), lower_median_id: median.id, lower_median_cents: median.amount };
      output = json('audit.json', data);
      assert.ok(task.grade(json('audit.json', { ...data, lower_median_id: -1 })).score < 1);
    }
    assert.equal(task.grade(output).score, 1);
    assert.equal(task.grade({}).score, 0);
  }
});

test('held out task families use distinct prompts and stable fixtures', () => {
  for (const family of ['binary', 'mixed', 'browser'] as const) {
    const tasks = (['dev', 'holdout', 'transfer'] as const).map(split => makeTask(split, family, 1, 1));
    assert.equal(new Set(tasks.map(t => t.prompt)).size, 3);
    const first = makeTask('holdout', family, 1, 1);
    const second = makeTask('holdout', family, 1, 1);
    assert.equal(first.prompt, second.prompt);
    assert.deepEqual(first.fixtures, second.fixtures);
    assert.deepEqual(first.outputs, second.outputs);
  }
});


test('promotion binary independently grades a new derived field', () => {
  for (let i = 1; i <= 5; i++) {
    const task = makeTask('promotion', 'binary', 3, i);
    const rows = readRows(task.fixtures['records.rpi'] as Uint8Array).filter(row =>
      i === 1 || (i === 2 && row.status === 1) || (i === 3 && row.status === 0) ||
      (i === 4 && row.amount >= 0) || (i === 5 && (row.category === 1 || row.category === 3)));
    const groups = Array.from({ length: 4 }, (_, category) => {
      const selected = rows.filter(row => row.category === category);
      return { category, count: selected.length, total_cents: selected.reduce((sum, row) => sum + row.amount, 0) };
    });
    const report = { count: rows.length, total_cents: rows.reduce((sum, row) => sum + row.amount, 0), groups,
      negative_count: rows.filter(row => row.amount < 0).length };
    assert.equal(task.grade(json('report.json', report)).score, 1);
    assert.ok(task.grade(json('report.json', { ...report, negative_count: report.negative_count + 1 })).failed.includes('negative count'));
  }
});
