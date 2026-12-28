// The command on invented repositories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const script = path.resolve(import.meta.dirname, '../scripts/checks/data-shrink.mjs');
const long = 'Lines answer day and night, holidays included.';
const seed = {
  'data/lines.json': JSON.stringify({ lines: [{ id: 'a', phone: '1', about: long }, { id: 'b', phone: '2', about: 'two' }] }),
  'data/電話.json': JSON.stringify({ n: ['1', '2'] }),
  'lib/terms.ts': 'export const TERMS: readonly string[] = ["one", "two"];\nexport const HOURS = new Map([["a", "all day"]]);\n',
  'config.json': JSON.stringify({ base: 'HEAD', dirs: ['data'], modules: ['lib/terms.ts'], allowFile: 'allow.json', requireReason: true, falseIsEmpty: false, shortened: { minLength: 20, keepRatio: 0.5 } }),
  'allow.json': JSON.stringify({ entries: [] }),
};

function run(files = {}, args = ['--config', 'config.json']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shrink-'));
  const write = (f, body) => {
    const p = path.join(root, f);
    if (body === null) return fs.rmSync(p);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: root, stdio: 'ignore' });
  try {
    for (const [f, body] of Object.entries(seed)) write(f, body);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');
    for (const [f, body] of Object.entries(files)) write(f, body);
    git('add', '-A');
    const r = spawnSync(process.execPath, [script, '--repo', root, ...args, '--json'], { encoding: 'utf8' });
    const out = r.status === 2 ? null : JSON.parse(r.stdout);
    return { code: r.status, out, lost: out?.regressions.map((b) => [b.file, b.lost ?? null]), err: r.stderr };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const lines = (rows) => ({ 'data/lines.json': JSON.stringify({ lines: rows }) });
const a = { id: 'a', phone: '1', about: long };
const b = { id: 'b', phone: '2', about: 'two' };

test('unchanged passes', () => {
  const r = run();
  assert.deepEqual([r.code, r.out.checked], [0, 0]);
});

test('one removed entry, one emptied field', () => {
  assert.deepEqual(run(lines([b])).lost, [['data/lines.json', ['lines[id=a].id', 'lines[id=a].phone', 'lines[id=a].about']]]);
  assert.deepEqual(run(lines([{ ...a, phone: '' }, b])).lost, [['data/lines.json', ['lines[id=a].phone']]]);
});

test('one shortened text is listed and does not stop', () => {
  const r = run(lines([{ ...a, about: 'Lines.' }, b]));
  assert.equal(r.code, 0);
  assert.deepEqual(r.out.shortened, [{ file: 'data/lines.json', path: 'lines[id=a].about', from: long.length, to: 6 }]);
});

test('an allowed removal needs both a reason and a ruling', () => {
  const allow = (entry) => run({ ...lines([b]), 'allow.json': JSON.stringify({ entries: [{ file: 'data/lines.json', entry: 'lines[id=a].', ...entry }] }) }).code;
  assert.equal(allow({ reason: 'closed', ruling: 'R1' }), 0);
  assert.equal(allow({ reason: 'closed' }), 1);
  assert.equal(allow({}), 1);
});

test('an allow entry covers its own path only, never a longer id', () => {
  const under = (entry, gone) =>
    run({ ...lines(gone), 'allow.json': JSON.stringify({ entries: [{ file: 'data/lines.json', entry, reason: 'r', ruling: 'R' }] }) }).code;
  assert.equal(under('lines', []), 0, 'a whole list by its name');
  assert.equal(under('line', []), 1);
  assert.equal(under('lines[id=a]', [b]), 0);
  assert.equal(under('lines[id=a].', [b]), 0);
  assert.equal(under('lines[id=a', [b]), 1, 'an unclosed label');
  assert.equal(under('lines[id=', [b]), 1);
});

test('a listed folder that neither side has is exit 2; a mistyped config key too', () => {
  assert.equal(run({}, ['--dir', 'dta', '--base', 'HEAD']).code, 2);
  assert.equal(run({}, ['--dir', 'data', '--dir', 'dta', '--base', 'HEAD']).code, 2);
  assert.equal(run({}, ['--dir', 'data/', '--base', 'HEAD']).code, 0);
  const config = (more) => run({ 'config.json': JSON.stringify({ base: 'HEAD', dirs: ['data'], ...more }) }).code;
  assert.equal(config({ alsoGone: ['nowhere'] }), 2);
  assert.equal(config({ keyFeilds: ['id'] }), 2);
  assert.equal(config({ keyFields: ['id'] }), 0);
});

test('a non-ASCII file name is compared', () => {
  assert.equal(run({ 'data/電話.json': JSON.stringify({ n: ['1'] }) }).code, 1);
});

test('a data module: a removed item or map row fails, a longer list passes, an unloadable one is exit 2', () => {
  assert.deepEqual(run({ 'lib/terms.ts': 'export const TERMS = ["one"];\nexport const HOURS = new Map([["a", "all day"]]);\n' }).lost, [['lib/terms.ts', ['TERMS[#1]']]]);
  assert.equal(run({ 'lib/terms.ts': 'export const TERMS = ["one", "two"];\nexport const HOURS = new Map();\n' }).code, 1);
  assert.equal(run({ 'lib/terms.ts': 'export const TERMS = ["one", "two", "three"];\nexport const HOURS = new Map([["a", "all day"]]);\n' }).code, 0);
  assert.equal(run({ 'lib/terms.ts': 'import x from "./missing.ts";\nexport const TERMS = x;\n' }).code, 2);
  assert.equal(run({ 'lib/terms.ts': null }).code, 1, 'a deleted module');
});

test('a skipped file is noted when changed and still fails when deleted', () => {
  const skip = { 'config.json': JSON.stringify({ base: 'HEAD', dirs: ['data'], skip: ['data/lines.json'] }) };
  const r = run({ ...skip, ...lines([b]) });
  assert.equal(r.code, 0);
  assert.match(r.out.notes.join('\n'), /data\/lines\.json: changed, not compared/);
  assert.equal(run({ ...skip, 'data/lines.json': null }).code, 1);
});

test('deleted and renamed files', () => {
  assert.deepEqual(run({ 'data/lines.json': null }).out.regressions.map((r) => [r.file, r.deleted]), [['data/lines.json', true]]);
  assert.equal(run({ 'data/lines.json': null, 'data/moved.json': seed['data/lines.json'] }).code, 0);
  assert.equal(run({ 'data/lines.json': null, 'data/moved.json': '{"lines":[]}' }).code, 1);
  assert.equal(run({ 'data/lines.json': null, 'allow.json': JSON.stringify({ entries: [{ file: 'data/lines.json', reason: 'gone', ruling: 'R2' }] }) }).code, 0);
});

test('a file that cannot be read now is a failure; what cannot be run is exit 2, never a pass', () => {
  assert.equal(run({ 'data/lines.json': '{oops' }).code, 1);
  assert.equal(run({}, ['--config', 'none.json']).code, 2);
  assert.equal(run({}, ['--config', 'config.json', '--base', 'no-such-ref']).code, 2);
  assert.equal(run({}, ['--dir', 'data', '--base', 'HEAD', '--alow-file', 'x']).code, 2);
  assert.equal(run({}, []).code, 2);
  assert.equal(run({}, ['--module', 'lib/gone.ts', '--base', 'HEAD']).code, 2);
});
