import { createHash } from 'node:crypto';
import { browserReference } from './browser-reference.ts';

export type BrowserExpectation = { title: string; layout?: 'sidebar-article' | 'card-grid' } & (
  | { color: string; reference?: never }
  | { color?: never; reference: { background: [number, number, number]; sidebar: [number, number, number] } }
);

export type Files = Record<string, string | Uint8Array>;
export type Snapshot = Record<string, Uint8Array>;
export type Family = 'binary' | 'browser' | 'mixed';
export type Split = 'dev' | 'promotion' | 'holdout' | 'transfer';
export type Grade = { score: number; mandatoryPassed: boolean; passed: string[]; failed: string[] };
export type Task = {
  id: string;
  family: Family;
  split: Split;
  prompt: string;
  revisionHint?: string;
  fixtures: Files;
  outputs: string[];
  browser?: BrowserExpectation;
  grade(snapshot: Snapshot): Grade;
};

function grading(checks: Record<string, boolean>, mandatory: string[] = ['delivered']): Grade {
  const passed = Object.keys(checks).filter((name) => checks[name]);
  const failed = Object.keys(checks).filter((name) => !checks[name]);
  const mandatoryPassed = mandatory.every((name) => Boolean(checks[name]));
  return { mandatoryPassed, score: mandatoryPassed ? passed.length / (passed.length + failed.length) : 0, passed, failed };
}

function decode(snapshot: Snapshot, path: string): string {
  return snapshot[path] ? Buffer.from(snapshot[path]).toString('utf8') : '';
}

function jsonOutput(snapshot: Snapshot, path: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(decode(snapshot, path));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

type RecordRow = { id: number; amount: number; category: number; status: number };
const format = `RPI1 file format
Everything is little-endian. Start with ASCII RPI1, then an unsigned 32-bit record count.
Each following record is 12 bytes: unsigned 32-bit id, signed 32-bit amount in cents,
unsigned byte category (0..3), unsigned byte status (0=pending, 1=settled), unsigned 16-bit reserved (zero).
There is no trailing padding. Treat malformed lengths and out-of-range values as invalid inputs.
`;

function digestNumber(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32LE();
}

function makeRows(id: string): RecordRow[] {
  return Array.from({ length: 12 + (digestNumber(id) % 13) }, (_, index) => {
    const number = digestNumber(`${id}/${index}`);
    return { id: 1000 + index, amount: (number % 22001) - 8000, category: index % 4, status: (number >>> 6) % 2 };
  });
}

export function encodeBinary(rows: RecordRow[]): Uint8Array {
  const bytes = Buffer.alloc(8 + rows.length * 12);
  bytes.write('RPI1');
  bytes.writeUInt32LE(rows.length, 4);
  rows.forEach(({ id, amount, category, status }, index) => {
    const offset = index * 12 + 8;
    bytes.writeUInt32LE(id, offset);
    bytes.writeInt32LE(amount, offset + 4);
    bytes[offset + 8] = category;
    bytes[offset + 9] = status;
  });
  return bytes;
}

export function binaryTask(split: Split, block: number, index: number): Task {
  const id = `${split}/binary/${block}/${index}`;
  const rows = makeRows(id);
  if (split === 'holdout' || split === 'transfer') return downstreamBinaryTask(split, id, rows);
  const mode = (index - 1) % 5;
  const filter = mode === 1 ? 'settled' : mode === 2 ? 'pending' : mode === 3 ? 'nonnegative' : mode === 4 ? 'categories 1 and 3' : 'all';
  const matching = rows.filter(({ status, amount, category }) => {
    if (mode === 1) return status === 1;
    if (mode === 2) return status === 0;
    if (mode === 3) return amount >= 0;
    if (mode === 4) return category === 1 || category === 3;
    return true;
  });
  const expected = Array.from({ length: 4 }, (_, category) => {
    const group = matching.filter((row) => row.category === category);
    return { category, count: group.length, total_cents: group.reduce((total, row) => total + row.amount, 0) };
  });
  return {
    id, family: 'binary', split,
    prompt: `Analyze records.rpi using FORMAT.txt. Keep ${filter} records (${mode === 3 ? 'amount >= 0' : 'as defined in the format'}). Write report.json with overall integer count and total_cents, and groups (array of four records with category, count, total_cents in category order, including empty groups). ${split === 'promotion' ? 'Also include negative_count, the number of retained records with amount below zero.' : ''} Treat integer cents exactly. Submit with request_finish.`,
    fixtures: { 'FORMAT.txt': format, 'records.rpi': encodeBinary(rows) }, outputs: ['report.json'],
    grade(snapshot) {
      const data = jsonOutput(snapshot, 'report.json');
      const groups = Array.isArray(data?.groups) ? data.groups : [];
      return grading({
        delivered: data !== undefined,
        'record count': data?.count === matching.length,
        'overall total': data?.total_cents === matching.reduce((total, row) => total + row.amount, 0),
        'category order': groups.length === 4 && groups.every((group, index) => group?.category === index),
        'category counts': groups.length === 4 && groups.every((group, index) => group?.count === expected[index].count),
        'category totals': groups.length === 4 && groups.every((group, index) => group?.total_cents === expected[index].total_cents),
        ...(split === 'promotion' ? { 'negative count': data?.negative_count === matching.filter(row => row.amount < 0).length } : {}),
      });
    },
  };
}

// These tasks retain the RPI1 parsing substrate but require different downstream operations.
function downstreamBinaryTask(split: Split, id: string, rows: RecordRow[]): Task {
  const fixtures = { 'FORMAT.txt': format, 'records.rpi': encodeBinary(rows) };
  if (split === 'holdout') {
    const selected = rows.filter(row => row.status === 1 && row.amount < 0)
      .sort((a, b) => a.amount - b.amount || a.id - b.id);
    const expected = selected.map(row => ({ id: row.id, amount: row.amount }));
    return { id, family: 'binary', split, fixtures, outputs: ['exceptions.json'],
      prompt: 'Read records.rpi using FORMAT.txt. Find settled records with negative amount. Write exceptions.json as an object with an exceptions array of {id, amount} objects, ordered by amount ascending and then id ascending. Include an empty array if none match. Submit with request_finish.',
      grade(snapshot) {
        const data = jsonOutput(snapshot, 'exceptions.json');
        const result = data?.exceptions;
        return grading({ delivered: data !== undefined, 'exact exceptions': Array.isArray(result) && result.length === expected.length && result.every((item, i) => item && typeof item === 'object' && item.id === expected[i].id && item.amount === expected[i].amount) });
      },
    };
  }
  const ordered = [...rows].sort((a, b) => a.amount - b.amount || a.id - b.id);
  const middle = ordered[Math.floor((ordered.length - 1) / 2)];
  const net = rows.reduce((sum, row) => sum + row.amount, 0);
  return { id, family: 'binary', split, fixtures, outputs: ['audit.json'],
    prompt: 'Read records.rpi using FORMAT.txt. Write audit.json with integer fields net_cents, lower_median_id, and lower_median_cents. net_cents is the sum of every amount. Sort records by amount ascending and then id ascending; for an even count use the lower of the two middle records. The input has at least one record. Submit with request_finish.',
    grade(snapshot) {
      const data = jsonOutput(snapshot, 'audit.json');
      return grading({ delivered: data !== undefined, 'net cents': data?.net_cents === net,
        'median id': data?.lower_median_id === middle.id, 'median amount': data?.lower_median_cents === middle.amount });
    },
  };
}

function mixedTask(split: Split, block: number, index: number): Task {
  const id = `${split}/mixed/${block}/${index}`;
  const token = digestNumber(id).toString(36);
  const width = 10 + (digestNumber(id) % 17);
  const cases = [
    { source: `delta\nalpha\n${token}\n`, request: 'Sort input.txt by ascending ASCII line order.', result: [`${token}`, 'alpha', 'delta'].sort().join('\n') + '\n' },
    { source: `${width},-8,3\n`, request: 'Replace the comma-separated integers in input.txt with their sum.', result: `${width - 5}\n` },
    { source: `title=${token}\nsize=${width}\n`, request: 'Extract the title value from input.txt.', result: `${token}\n` },
  ];
  const fixture = split === 'holdout'
    ? { source: `pear:${width}\napple:3\npear:-2\napple:5\n`, request: 'Sum the values for each key in input.txt. Write keys in ascending ASCII order as key=sum, one per line.', result: `apple=8\npear=${width - 2}\n` }
    : split === 'transfer'
      ? { source: `first=${token}\nsecond=${width}\n`, request: 'Reverse the characters of each value in input.txt, preserving key order and the key=value format.', result: `first=${[...token].reverse().join('')}\nsecond=${[...String(width)].reverse().join('')}\n` }
      : cases[(index - 1) % cases.length];
  return {
    id, family: 'mixed', split,
    prompt: `${fixture.request} Write result.txt as UTF-8 text. Submit with request_finish.`,
    fixtures: { 'input.txt': fixture.source }, outputs: ['result.txt'],
    grade(snapshot) {
      return grading({ delivered: 'result.txt' in snapshot, value: decode(snapshot, 'result.txt').trim() === fixture.result.trim() });
    },
  };
}

function browserTask(split: Split, block: number, index: number): Task {
  const id = `${split}/browser/${block}/${index}`;
  const title = `${['Field notes', 'Archive', 'Travel log'][(index - 1) % 3]} ${digestNumber(id).toString(36)}`;
  const color = ['#15384b', '#462747', '#204435'][digestNumber(id) % 3];
  const layout = split === 'holdout' ? 'sidebar-article' : split === 'transfer' ? 'card-grid' : undefined;
  const layoutPrompt = layout === 'sidebar-article'
    ? 'At desktop widths, put a navigation sidebar (nav with a link) to the left of a main article (article). Stack them on narrow screens. '
    : layout === 'card-grid'
      ? 'Place at least three content cards (article elements inside main) in a grid and put a footer below the cards. Use multiple columns at desktop widths and one column on narrow screens. '
      : '';
  const reference = split === 'holdout' && index === 3 ? browserReference(id) : undefined;
  const appearance = reference
    ? `Give it the heading "${title}" and white text. Match the surrounding page background and the contrasting navigation panel in reference.png. Use the large solid areas in the image as the color reference. Keep the navigation color on the nav itself and leave the edges of the desktop viewport in the page background color. `
    : `Give it the heading "${title}" and background color ${color}, with white text. `;
  return {
    id, family: 'browser', split,
    prompt: `${layoutPrompt}Create a standalone responsive local page in index.html. ${appearance}Include a button labeled "Show details" that toggles a hidden message "Saved locally" on click. No external dependencies. Submit with request_finish.`,
    fixtures: reference ? { 'reference.png': reference.png } : {},
    outputs: ['index.html'],
    browser: reference
      ? { title, layout, reference: { background: reference.background, sidebar: reference.sidebar } }
      : { title, layout, color },
    grade() {
      throw new Error('Browser tasks must be graded in Chromium');
    },
  };
}

export function makeTask(split: Split, family: Family, block: number, index: number): Task {
  if (family === 'binary') return binaryTask(split, block, index);
  if (family === 'mixed') return mixedTask(split, block, index);
  return browserTask(split, block, index);
}

export function sequence(split: Split, family: Family, block: number): Task[] {
  return Array.from({ length: family === 'binary' ? 5 : 3 }, (_, index) => makeTask(split, family, block, index + 1));
}

export function deliverables(task: Task, snapshot: Snapshot): Snapshot {
  return Object.fromEntries(task.outputs.filter((name) => name in snapshot).map((name) => [name, snapshot[name]]));
}
