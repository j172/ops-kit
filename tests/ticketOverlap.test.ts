import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain .mjs module, no type declarations
import { findOverlaps, mayChangePaths, openTicket } from '../scripts/lib/ticketOverlap.mjs';
// @ts-expect-error plain .mjs module, no type declarations
import { resolveConfig } from '../scripts/lib/ticketLint.mjs';

const t = (id: string, ...paths: string[]) => ({ id, paths });
const hits = (...tk: { id: string; paths: string[] }[]) => findOverlaps(tk).length;
const closed = resolveConfig().closedRe;

test('same file, directory and glob overlaps, both ways', () => {
  assert.equal(hits(t('a', 'src/x.ts'), t('b', 'src/x.ts', 'src/y.ts')), 1);
  assert.equal(hits(t('a', 'src/lib/'), t('b', 'src/lib/x.ts')), 1);
  assert.equal(hits(t('a', 'src/lib/x.ts'), t('b', 'src/lib/')), 1);
  assert.equal(hits(t('a', 'tests/*.test.ts'), t('b', 'tests/foo.test.ts')), 1);
  assert.equal(hits(t('a', 'src/a/b/c.ts'), t('b', 'src/**/*.ts')), 1);
});

test('unrelated paths and similar prefixes do not overlap', () => {
  assert.equal(hits(t('a', 'src/lib/x.ts'), t('b', 'src/lib2/x.ts'), t('c', 'docs/')), 0);
  assert.equal(hits(t('a', 'tests/*.test.ts'), t('b', 'tests/fixtures/x.json')), 0);
});

test('every written shape of the list is read', () => {
  const want = ['src/a.ts', 'src/lib/'];
  assert.deepEqual(mayChangePaths('May change: `src/a.ts`, `src/lib/`. Nothing else.'), want);
  assert.deepEqual(mayChangePaths('- May change: src/a.ts, src/lib/. Nothing else.'), want);
  assert.deepEqual(mayChangePaths('**May change:**\n- `src/a.ts`\n- src/lib/ (new)\n\nDone when:\n- `npm run x` passes'), want);
  assert.deepEqual(mayChangePaths('May change:\r\n- src/a.ts\r\n- src/lib/\r\n'), want);
  assert.deepEqual(mayChangePaths('## May change\n\n- src/a.ts: the header\n- src/lib/\n\n## Done when\n- tests/z.test.ts passes'), ['src/a.ts', 'src/lib/']);
  assert.deepEqual(mayChangePaths('## May change\n- src/**/*.ts\nDone when the tests pass.'), ['src/**/*.ts']);
});

test('prose alone is never a path, so two tickets do not collide on it', () => {
  assert.deepEqual(mayChangePaths('May change: the menu component. Nothing else.'), []);
  assert.deepEqual(mayChangePaths('No list here'), []);
});

test('a "Nothing in" sentence names no path', () => {
  assert.deepEqual(mayChangePaths('May change: `docs/a.md`. Nothing in `src/` yet.'), ['docs/a.md']);
});

test('** matches zero or more folders, ? is one character, a folder needs no slash', () => {
  assert.equal(hits(t('a', 'src/**/*.ts'), t('b', 'src/x.ts')), 1);
  assert.equal(hits(t('a', 'src/**/*.ts'), t('b', 'src/lib/')), 1);
  assert.equal(hits(t('a', 'src/lib/'), t('b', 'src/**/*.ts')), 1);
  assert.equal(hits(t('a', 'src/a?.ts'), t('b', 'src/ab.ts')), 1);
  assert.equal(hits(t('a', 'src/a?.ts'), t('b', 'src/a.ts')), 0);
  assert.equal(hits(t('a', 'src/lib'), t('b', 'src/lib/x.ts')), 1);
  assert.equal(hits(t('a', 'src/lib/x.ts'), t('b', 'src/lib')), 1);
  assert.equal(hits(t('a', 'docs/*.md'), t('b', 'src/')), 0);
});

test('bold label, mixed ticked and unticked items, and the next label ends the list', () => {
  assert.deepEqual(mayChangePaths('**May change**:\n- src/a.ts\n'), ['src/a.ts']);
  assert.deepEqual(mayChangePaths('May change: `src/a.ts`, src/b.ts'), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(mayChangePaths('May change: `src/a.ts`, e.g. the header'), ['src/a.ts']);
  assert.deepEqual(mayChangePaths('May change:\n- src/a.ts\nDone:\n- tests/z.test.ts passes'), ['src/a.ts']);
});

test('a list with no readable path is kept and reported, not dropped', () => {
  assert.deepEqual(openTicket('a', 'May change: the menu.', closed), { id: 'a', paths: [] });
  assert.equal(openTicket('a', 'No list here', closed), null);
});

test('package.json and package-lock.json are one unit; exempt paths are skipped', () => {
  const a = openTicket('a', 'May change: `package.json`', closed);
  const b = openTicket('b', 'May change: `package-lock.json`', closed);
  assert.equal(findOverlaps([a, b]).length, 1);
  assert.equal(findOverlaps([t('a', 'tests/g.json'), t('b', 'tests/g.json')], ['tests/g.json']).length, 0);
});

test('closed status is configurable', () => {
  assert.equal(openTicket('a', 'Status: closed\nMay change: `src/x.ts`', closed), null);
  assert.equal(openTicket('a', '- Status: merged in #1\nMay change: `src/x.ts`', closed), null);
  assert.equal(openTicket('a', '# X | **Status:** CANCELLED | Lane: y\nMay change: `src/x.ts`', closed), null);
  assert.notEqual(openTicket('a', 'Status: finished\nMay change: `src/x.ts`', closed), null);
  assert.equal(openTicket('a', 'Status: finished\nMay change: `src/x.ts`', resolveConfig({ closedStatusPattern: 'finished' }).closedRe), null);
});

test('CLI --overlap: exit 1 with one line per pair, exit 0 when clear, exit 2 with a ticket argument', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ticket-overlap-'));
  const dir = join(repo, '.scratch', 'feat', 'issues');
  mkdirSync(dir, { recursive: true });
  const cli = fileURLToPath(new URL('../scripts/ops/ticket-lint.mjs', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, '--overlap', '--repo', repo, ...args], { encoding: 'utf8' });
  writeFileSync(join(dir, '01.md'), 'May change: `src/x.ts`\n');
  assert.equal(run().status, 0);
  writeFileSync(join(dir, '02.md'), 'May change: `src/x.ts`\n');
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /OVERLAP feat\/01\.md <-> feat\/02\.md: src\/x\.ts vs src\/x\.ts/);
  assert.equal(run('some.md').status, 2);
  writeFileSync(join(dir, '03.md'), 'May change: the menu.\n');
  assert.match(run().stdout, /1 open ticket\(s\) with a May change list but no readable path \(not compared\): feat\/03\.md/);
});
