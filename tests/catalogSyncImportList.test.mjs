// CATALOG-IMPORT-GUARD-01: a long id list must not travel on the SSH command line (it was cut near 8 KB and only part of the rows were imported, with exit 0).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { importCmd, importStdin, INLINE_IDS_MAX } from '../scripts/lib/catalogSyncOps.mjs';

const PFX = '$HOME/bin';
const ids = Array.from({ length: 1039 }, (_, i) => `123456789.${10000000000 + i}`);

test('a long list goes on stdin: the command stays short and says how many ids it sends', () => {
  const cmd = importCmd('/home/u/app', 'catalog-mall-1', ids, PFX, '2026-12-28T09:00:00+08:00');
  assert.ok(cmd.length < 1000, String(cmd.length));
  assert.match(cmd, / --expect 1039 --only "\$\(cat\)" --exported-at 2026-12-28T09:00:00\+08:00$/);
  assert.equal(importStdin(ids), ids.join(','));
});

test('the host shell turns stdin back into the whole list', (t) => {
  const tail = importCmd('/a', 'r-1', ids, PFX).split('import-catalog.js ')[1].replace(/--catalog \S+ /, '');
  let out;
  try {
    out = execFileSync('bash', ['-c', `printf '%s\\n' ${tail}`], { input: importStdin(ids), encoding: 'utf8' });
  } catch (err) {
    if (err.code === 'ENOENT') return t.skip('no bash here');
    throw err;
  }
  assert.deepEqual(out.trim().split('\n'), ['--expect', '1039', '--only', ids.join(',')]);
});

test('a short list stays on the command line and sends nothing on stdin', () => {
  const few = ids.slice(0, 2);
  assert.match(importCmd('/a', 'r-1', few, PFX), new RegExp(` --only ${few.join(',').replaceAll('.', '\\.')}$`));
  assert.equal(importStdin(few), undefined);
  const edge = ids.slice(0, Math.floor((INLINE_IDS_MAX + 1) / 22));
  assert.ok(importCmd('/a', 'r-1', edge, PFX).length < INLINE_IDS_MAX + 500);
});

test('the sync sends that stdin and keeps the whole import output in a file', () => {
  const src = readFileSync(new URL('../scripts/deploy/catalog-sync.mjs', import.meta.url), 'utf8');
  assert.match(src, /importCmd\(appDir, runId, importIds, pathPrefix, exportedAt\), importStdin\(importIds\)/);
  assert.match(src, /writeFileSync\(importLog, imp\.stdout/);
});
