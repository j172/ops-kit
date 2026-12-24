// The data PR of a catalog sync carries the day file (data/shopee-first-seen.json) next to the catalog; the host never gets it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALLOWED_COPY, dataPrPlan } from '../scripts/lib/catalogSyncOps.mjs';

const base = { runId: 'catalog-mall-1766000000', date: '2026-12-26', summary: 'x', worktree: '/t/wt', file: '/o/shopee-products.json' };
const flat = (p) => p.steps.map(([c, a]) => [c, ...a].join(' '));

test('with a day file: both files are copied and added before the commit', () => {
  const steps = flat(dataPrPlan({ ...base, seenFile: '/o/shopee-first-seen.json' }));
  const commit = steps.findIndex((l) => l.includes(' commit '));
  for (const l of [
    'copy /o/shopee-products.json /t/wt/data/shopee-products.json',
    'git -C /t/wt add data/shopee-products.json',
    'copy /o/shopee-first-seen.json /t/wt/data/shopee-first-seen.json',
    'git -C /t/wt add data/shopee-first-seen.json',
  ]) {
    const at = steps.indexOf(l);
    assert.ok(at >= 0 && at < commit, l);
  }
  assert.ok(steps.indexOf('copy /o/shopee-first-seen.json /t/wt/data/shopee-first-seen.json') < steps.indexOf('git -C /t/wt add data/shopee-first-seen.json'));
});

test('without one (an older mall checkout) the plan is the catalog alone', () => {
  const steps = flat(dataPrPlan(base));
  assert.equal(steps.filter((l) => l.startsWith('copy ')).length, 1);
  assert.ok(!steps.some((l) => l.includes('first-seen')));
});

test('the command takes the day file from <out> only when it exists, and it is never on the host copy list', () => {
  const src = readFileSync(new URL('../scripts/deploy/catalog-sync.mjs', import.meta.url), 'utf8');
  assert.match(src, /const seenFile = join\(out, 'shopee-first-seen\.json'\);/);
  assert.match(src, /seenFile: existsSync\(seenFile\) \? seenFile : undefined/);
  assert.deepEqual([...ALLOWED_COPY], ['shopee-products.json']);
});
