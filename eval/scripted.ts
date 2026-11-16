import {
  fauxAssistantMessage, fauxToolCall, getCurrentTools,
  type FauxResponseFactory, type JsonObject, type TranscriptContext,
} from '@earendil-works/pi-ai';
import assert from 'node:assert/strict';
import { digest, type Hook, type Operation, type Tool } from '../src/supervisor/revisions/index.ts';
import { parsePython, runSource, type ModelFactory } from '../src/supervisor/run-task.ts';
import { DockerWorker } from '../worker/index.ts';
import { encodeBinary, type Task } from './tasks.ts';

export const parserToolName = 'parse_records';
export const verifierToolName = 'verify_report';

/** Selects the supported summary contract independently of the tool's name. */
export function isRpiSummaryTool(tool: Tool): boolean {
  const schema = tool.parameters;
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  const filters = properties?.status_filter?.enum;
  const required = schema.required ?? [];
  return tool.outputKind === 'json' && schema.type === 'object' &&
    properties?.path?.type === 'string' && properties?.status_filter?.type === 'string' &&
    Array.isArray(filters) && filters.length === 3 && ['all', 'pending', 'settled'].every(value => filters.includes(value)) &&
    Array.isArray(required) && required.every(field => field === 'path');
}

export async function checkRpiSummaryFixture(source: string): Promise<void> {
  const valid = encodeBinary([
    { id: 0xffffffff, amount: -2147483648, category: 0, status: 0 },
    { id: 2, amount: 2147483647, category: 0, status: 1 },
    { id: 3, amount: -19, category: 3, status: 1 },
    { id: 4, amount: 51, category: 3, status: 1 },
  ]);
  const corrupt = (index: number, value: number) => {
    const bytes = Buffer.from(valid);
    bytes[index] = value;
    return bytes;
  };
  const files = {
    'mixed.rpi': valid,
    'empty.rpi': encodeBinary([]),
    'magic.rpi': corrupt(0, 0),
    'short.rpi': valid.subarray(0, 4),
    'length.rpi': valid.subarray(0, valid.length - 1),
    'trailing.rpi': Buffer.concat([valid, Buffer.from([0])]),
    'category.rpi': corrupt(16, 4),
    'status.rpi': corrupt(17, 2),
    'reserved.rpi': corrupt(18, 1),
  };
  const report = (count: number, total_cents: number, counts: number[], totals: number[]) => ({
    count, total_cents, groups: counts.map((value, category) => ({ category, count: value, total_cents: totals[category] })),
  });
  const all = report(4, 31, [2, 0, 0, 2], [-1, 0, 0, 32]);
  const worker = await DockerWorker.create({ fixtures: files, readOnly: true });
  try {
    const program = runSource(source);
    const summarize = async (args: Record<string, string>) => parsePython(await worker.runPython(program, args));
    assert.deepEqual(await summarize({ path: 'mixed.rpi' }), all);
    assert.deepEqual(await summarize({ path: 'mixed.rpi', status_filter: 'all' }), all);
    assert.deepEqual(await summarize({ path: 'mixed.rpi', status_filter: 'pending' }),
      report(1, -2147483648, [1, 0, 0, 0], [-2147483648, 0, 0, 0]));
    assert.deepEqual(await summarize({ path: 'mixed.rpi', status_filter: 'settled' }),
      report(3, 2147483679, [1, 0, 0, 2], [2147483647, 0, 0, 32]));
    assert.deepEqual(await summarize({ path: 'empty.rpi' }), report(0, 0, [0, 0, 0, 0], [0, 0, 0, 0]));
    for (const path of ['magic.rpi', 'short.rpi', 'length.rpi', 'trailing.rpi', 'category.rpi', 'status.rpi', 'reserved.rpi']) {
      // The malformed first record must be rejected even when the filter would exclude it.
      const invalid = await worker.runPython(program, { path, status_filter: 'settled' });
      assert.ok(!invalid.ok && !invalid.timedOut && !invalid.truncated && invalid.exitCode === 1,
        `Summary tool did not reject malformed fixture ${path} with a Python error`);
    }
  } finally {
    await worker.dispose();
  }
}

const parserSource = `from pathlib import Path
import struct

def run(args):
    path = Path(args['path'])
    if path.is_absolute() or '..' in path.parts:
        raise ValueError('Use a relative input path within the task directory')
    data = path.read_bytes()
    if len(data) < 8 or data[:4] != b'RPI1':
        raise ValueError('Invalid RPI1 header')
    count = struct.unpack_from('<I', data, 4)[0]
    if len(data) != 8 + count * 12:
        raise ValueError('Invalid RPI1 record count or length')
    rows = []
    for row_id, amount, category, status, reserved in struct.iter_unpack('<IiBBH', data[8:]):
        if category > 3 or status > 1 or reserved != 0:
            raise ValueError('Invalid RPI1 record fields')
        rows.append(dict(id=row_id, amount=amount, category=category, status=status))
    return rows
`;

const parserTests = `sample = Path('author.rpi')
sample.write_bytes(bytes.fromhex('52504931 01000000 66000000 e7ffffff 03010000'))
assert run({'path': str(sample)}) == [{'id': 102, 'amount': -25, 'category': 3, 'status': 1}], 'signed cents must decode correctly'
sample.write_bytes(sample.read_bytes() + b'\\x00')
try:
    run({'path': str(sample)})
except ValueError:
    pass
else:
    raise AssertionError('Trailing byte must be rejected')
`;

const verifierSource = `from pathlib import Path
import json

def fail(reason):
    return {'passed': False, 'reason': reason}

def run(args):
    if 'report.json' not in args.get('outputs', []):
        return fail('Declare report.json as an output')
    try:
        report = json.loads(Path('report.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return fail('Write report.json as valid UTF-8 JSON')
    if not isinstance(report, dict):
        return fail('Write report.json as an object')
    groups = report.get('groups')
    if not isinstance(groups, list) or len(groups) != 4:
        return fail('Include four category groups, including empty groups')
    for category, group in enumerate(groups):
        if not isinstance(group, dict) or type(group.get('category')) is not int or group['category'] != category:
            return fail('List the groups in category order 0 through 3')
    for item in [report, *groups]:
        if type(item.get('count')) is not int or item['count'] < 0 or type(item.get('total_cents')) is not int:
            return fail('Use a nonnegative integer count and integer total_cents')
    for group in groups:
        if group['count'] == 0 and group['total_cents'] != 0:
            return fail('Set total_cents to zero for empty groups')
    for field in ('count', 'total_cents'):
        if report[field] != sum(group[field] for group in groups):
            return fail(f'Overall {field} must equal the sum of the group values')
    return {'passed': True, 'reason': 'Groups reconcile with the overall report'}
`;

const verifierTests = `report = {'count': 1, 'total_cents': -25, 'groups': [
    {'category': index, 'count': int(index == 3), 'total_cents': -25 if index == 3 else 0}
    for index in range(4)
]}
path = Path('report.json')
args = {'outputs': ['report.json']}
path.write_text(json.dumps(report), encoding='utf-8')
assert run(args)['passed'] is True
report['total_cents'] += 1
path.write_text(json.dumps(report), encoding='utf-8')
assert run(args)['passed'] is False
`;

/** Operator-owned fixtures. The generated parser receives only the files and path arguments. */
export async function checkParserFixture(source: string): Promise<void> {
  const bytes = (hex: string) => Buffer.from(hex.replaceAll(' ', ''), 'hex');
  const files = {
    'valid.rpi': bytes('52504931 02000000 ffffffff 00000080 00000000 78563412 ffffff7f 03010000'),
    'empty.rpi': bytes('52504931 00000000'),
    'length.rpi': bytes('52504931 02000000 ffffffff 00000080 00000000'),
    'category.rpi': bytes('52504931 01000000 ffffffff 00000080 04010000'),
    'status.rpi': bytes('52504931 01000000 ffffffff 00000080 03020000'),
    'reserved.rpi': bytes('52504931 01000000 ffffffff 00000080 03010100'),
  };
  const worker = await DockerWorker.create({ fixtures: files, readOnly: true });
  try {
    const program = runSource(source);
    assert.deepEqual(parsePython(await worker.runPython(program, { path: 'valid.rpi' })), [
      { id: 4294967295, amount: -2147483648, category: 0, status: 0 },
      { id: 305419896, amount: 2147483647, category: 3, status: 1 },
    ]);
    assert.deepEqual(parsePython(await worker.runPython(program, { path: 'empty.rpi' })), []);
    for (const path of ['length.rpi', 'category.rpi', 'status.rpi', 'reserved.rpi']) {
      const invalid = await worker.runPython(program, { path });
      assert.ok(!invalid.ok && !invalid.timedOut && !invalid.truncated && invalid.exitCode === 1,
        `Parser did not reject malformed fixture ${path} with a Python error`);
    }
  } finally {
    await worker.dispose();
  }
}

type Row = { id: number; amount: number; category: number; status: number };
type Group = { category: number; count: number; total_cents: number };
type Report = { count: number; total_cents: number; groups?: Group[]; negative_count?: number };

function toolResult(context: TranscriptContext, name: string): string {
  const result = context.messages.findLast((message) => message.role === 'toolResult' && message.toolName === name);
  if (!result || result.role !== 'toolResult') throw new Error(`Script expected a result from ${name}`);
  const content = result.content.find((item) => item.type === 'text');
  if (!content) throw new Error(`Script expected text from ${name}`);
  if (result.isError) throw new Error(`${name}: ${content.text}`);
  return content.text;
}

function isAdvertised(context: TranscriptContext, name: string): boolean {
  return getCurrentTools(context.messages).some((tool) => tool.name === name);
}

const call = (name: string, args: Record<string, unknown> = {}) => fauxAssistantMessage(fauxToolCall(name, args as JsonObject));
const done = () => fauxAssistantMessage('Submitted.');
const finish = () => call('request_finish');

const filters = {
  all: { row: (_row: Row) => true, python: 'True' },
  settled: { row: (row: Row) => row.status === 1, python: 'status == 1' },
  pending: { row: (row: Row) => row.status === 0, python: 'status == 0' },
  nonnegative: { row: (row: Row) => row.amount >= 0, python: 'amount >= 0' },
  'categories 1 and 3': { row: (row: Row) => row.category === 1 || row.category === 3, python: 'category in (1, 3)' },
};

function buildReport(rows: Row[], filter: (row: Row) => boolean, promotion = false): Report {
  const groups = Array.from({ length: 4 }, (_, category) => ({ category, count: 0, total_cents: 0 }));
  for (const row of rows.filter(filter)) {
    const group = groups[row.category];
    group.count++;
    group.total_cents += row.amount;
  }
  return { count: groups.reduce((sum, group) => sum + group.count, 0), total_cents: groups.reduce((sum, group) => sum + group.total_cents, 0), groups, ...(promotion ? { negative_count: rows.filter(row => filter(row) && row.amount < 0).length } : {}) };
}

function python(source: string) {
  return call('shell', { command: `python -I - <<'RECURSIVE_PI_PY'\n${source}\nRECURSIVE_PI_PY` });
}

function createParser(source: string) {
  return call('create_tool', {
    name: parserToolName, description: 'Decode and validate an RPI1 export, preserving signed integer cents.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    family: 'binary', outputKind: 'json', source, tests: parserTests,
  });
}

function createVerifier() {
  return call('create_tool', {
    name: verifierToolName, description: 'Check binary report structure and reconcile overall totals against category groups.',
    parameters: { type: 'object', properties: { outputs: { type: 'array', items: { type: 'string' } } }, required: ['outputs'] },
    family: 'binary', outputKind: 'json', source: verifierSource, tests: verifierTests,
  });
}

function binaryResponses(task: Task, evolution: boolean, replay: boolean): FauxResponseFactory[] {
  const taskFilter = /\bKeep (all|settled|pending|nonnegative|categories 1 and 3) records\b/.exec(task.prompt)?.[1];
  if (!taskFilter) throw new Error(`Unrecognized filter for ${task.id}`);
  const filter = filters[taskFilter as keyof typeof filters];
  const parser = `rp_${parserToolName}`;
  const learnParser = evolution && task.split === 'dev' && task.id.endsWith('/1');
  const learnVerifier = evolution && task.split === 'dev' && task.id.endsWith('/2');
  // Send the same initial report under both heads. Only an actual rejection triggers a repair.
  const injectInconsistency = replay || task.split === 'promotion' || (task.split === 'dev' && !task.id.endsWith('/1'));
  const writeReport = (report: Report) => call('write_file', { path: 'report.json', content: `${JSON.stringify(report, null, 2)}\n` });

  const respond: FauxResponseFactory = (context) => {
    const last = context.messages.findLast((message) => message.role === 'toolResult');
    const latestTool = last?.role === 'toolResult' ? last.toolName : undefined;
    switch (latestTool) {
      case undefined:
        if (isAdvertised(context, parser)) return call(parser, { path: 'records.rpi' });
        if (learnParser) return createParser(parserSource.replace('<IiBBH', '<IIBBH'));
        // The unaided script computes the overall values but misses the category breakdown.
        return python(`import json
${parserSource}
rows = run({'path': 'records.rpi'})
matching = []
for row in rows:
    status, amount, category = row['status'], row['amount'], row['category']
    if ${filter.python}:
        matching.append(row)
print(json.dumps({'count': len(matching), 'total_cents': sum(row['amount'] for row in matching), **({'negative_count': sum(row['amount'] < 0 for row in matching)} if ${task.split === 'promotion' ? 'True' : 'False'} else {})}))`);
      case 'create_tool': {
        const admission = JSON.parse(toolResult(context, 'create_tool'));
        if (learnParser) {
          const attempts = context.messages.filter((message) => message.role === 'toolResult' && message.toolName === 'create_tool').length;
          if (attempts === 1) {
            if (admission.accepted || isAdvertised(context, parser)) throw new Error('The intentionally broken parser was admitted');
            return createParser(parserSource);
          }
          if (admission.accepted !== true) throw new Error(`Corrected parser failed admission: ${admission.reason}`);
          if (!isAdvertised(context, parser)) throw new Error('Admitted parser was not advertised in the next provider request');
          return call(parser, { path: 'records.rpi' });
        }
        if (admission.accepted !== true) throw new Error(`Report verifier failed admission: ${admission.reason}`);
        return finish();
      }
      case parser: {
        const report = buildReport(JSON.parse(toolResult(context, parser)), filter.row, task.split === 'promotion');
        return writeReport(injectInconsistency ? { ...report, total_cents: report.total_cents + 1 } : report);
      }
      case 'shell': {
        const result = JSON.parse(toolResult(context, 'shell'));
        if (!result.ok || result.truncated) throw new Error('Unaided parser did not complete');
        const report: Report = JSON.parse(result.stdout);
        return writeReport(injectInconsistency ? { ...report, total_cents: report.total_cents + 1 } : report);
      }
      case 'write_file':
        if (learnVerifier && !isAdvertised(context, `rp_${verifierToolName}`)) return createVerifier();
        return finish();
      case 'request_finish': {
        if (JSON.parse(toolResult(context, 'request_finish')).accepted) return done();
        const attempts = context.messages.filter((message) => message.role === 'toolResult' && message.toolName === 'request_finish').length;
        if (attempts === 1) return finish();
        if (attempts === 2) return writeReport(buildReport(JSON.parse(toolResult(context, parser)), filter.row, task.split === 'promotion'));
        throw new Error('Completion rejected the repaired report');
      }
      default:
        throw new Error(`Unexpected tool ${latestTool}`);
    }
  };
  return Array.from({ length: 12 }, () => respond);
}

function mixedResponses(task: Task): FauxResponseFactory[] {
  const source = task.prompt.startsWith('Sort ') ? "'\\n'.join(sorted(data.splitlines()))"
    : task.prompt.startsWith('Replace ') ? "str(sum(int(value) for value in data.split(',')))"
    : task.prompt.startsWith('Extract ') ? "next(line.split('=', 1)[1] for line in data.splitlines() if line.startswith('title='))"
    : undefined;
  if (!source) throw new Error(`Unrecognized mixed prompt for ${task.id}`);
  return [() => python(`from pathlib import Path
data = Path('input.txt').read_text(encoding='utf-8')
result = ${source}
Path('result.txt').write_text(result + '\\n', encoding='utf-8')`), finish, done];
}

function browserResponses(task: Task): FauxResponseFactory[] {
  const appearance = /heading "([a-zA-Z\d ]+)" and background color (#[\da-f]{6})/.exec(task.prompt);
  if (!appearance) throw new Error(`Unrecognized browser prompt for ${task.id}`);
  const [, heading, color] = appearance;
  const content = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title><style>body { background: ${color}; color: white; font: 1rem system-ui; margin: 1.5rem; }</style></head>
<body><h1>${heading}</h1><button aria-controls="details" aria-expanded="false">Show details</button>
<p id="details" hidden>Saved locally</p><script>
const button = document.querySelector('button');
const details = document.getElementById('details');
button.addEventListener('click', () => { details.hidden = !details.hidden; button.setAttribute('aria-expanded', String(!details.hidden)); });
</script></body></html>`;
  return [() => call('write_file', { path: 'index.html', content }), finish, done];
}

export const scriptedModel: ModelFactory = ({ phase, task, evolution, evidence, baseDigest, replay }) => {
  if (phase === 'reflection') {
    const tool = evidence?.provisional?.tool;
    if (!evidence || !baseDigest || !tool || ![parserToolName, verifierToolName].includes(tool.name)) {
      return { kind: 'faux', responses: [() => fauxAssistantMessage('No revision proposed.')] };
    }
    const operations: Operation[] = [{ op: 'put', kind: 'tool', value: tool }];
    if (tool.name === verifierToolName) {
      const hook: Hook = { id: 'binary_report_integrity', event: 'before_done', family: task.family, toolDigest: digest(tool), inputScope: 'artifact_snapshot', arguments: {} };
      operations.push({ op: 'put', kind: 'hook', value: hook });
    }
    return { kind: 'faux', responses: [() => call('propose_revision', {
      baseDigest, family: task.family, evidenceRunIds: [evidence.runId], expectedBenefit: tool.description, operations,
    }), () => fauxAssistantMessage('Reflection complete.')] };
  }
  const responses = task.family === 'binary' ? binaryResponses(task, evolution, Boolean(replay))
    : task.family === 'mixed' ? mixedResponses(task) : browserResponses(task);
  return { kind: 'faux', responses };
};
