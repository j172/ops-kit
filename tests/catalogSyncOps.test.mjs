// Tests for scripts/lib/catalogSyncOps.mjs and the guards of scripts/deploy/catalog-sync.mjs (CATALOG-DATA-SYNC-01). Plain node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs, assertCopyList, assertLockHeld, putCmd, importCmd, dumpCmd, parseDump, verifyReadBack, minRowsAfter, purgeArgs, catalogRunId, runDir, ALLOWED_COPY } from '../scripts/lib/catalogSyncOps.mjs';
import { lockAcquireCmd, lockReleaseCmd, lockId } from '../scripts/lib/pcDeploy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = resolve(root, 'scripts/deploy/catalog-sync.mjs');

test('args: dry run by default, --apply is explicit, mall only, tree and exports required', () => {
  const a = parseArgs(['--tree', 'T', '--exports', 'E']);
  assert.equal(a.errors.length, 0);
  assert.equal(a.args.apply, false);
  assert.equal(a.args.app, 'mall');
  assert.equal(parseArgs(['--tree', 'T', '--exports', 'E', '--apply']).args.apply, true);
  assert.ok(parseArgs(['--app', 'health', '--tree', 'T', '--exports', 'E']).errors.some((x) => /mall/.test(x)));
  assert.equal(parseArgs([]).errors.length, 2);
});

test('apply refuses without the lock (every write step calls the guard, after the lock is taken)', () => {
  assert.throws(() => assertLockHeld(null, 'import'), /without the shared deploy lock/);
  assert.doesNotThrow(() => assertLockHeld('pc-mall-1', 'import'));
  const src = readFileSync(CLI, 'utf8');
  for (const step of ["'copy the data file'", "'import'"]) assert.ok(src.includes('assertLockHeld(lockHeld, ' + step + ')'), step + ' is guarded');
  assert.ok(src.indexOf("assertLockHeld(lockHeld, 'copy the data file')") > src.indexOf('lockAcquireCmd(app, id, 45)'), 'the lock is taken before the first write');
});

test('lock: the SHARED mall lock commands are the deploy ones (same host lock file, same owner name)', () => {
  const id = lockId('mall', 1766000000000);
  assert.equal(lockAcquireCmd('mall', id, 45), 'node - acquire mall ' + id + ' 45');
  assert.equal(lockReleaseCmd('mall', id), 'node - release mall ' + id);
  const src = readFileSync(CLI, 'utf8');
  assert.match(src, /lockAcquireCmd\(app, id, 45\)/);
  assert.match(src, /lockReleaseCmd\(app, lockHeld\)/);
  assert.match(src, /fail\(3, 'deploy lock held/, 'a held lock stops the run (exit 3, same as the deploy)');
});

test('copy list: only shopee-products.json, nothing else, no traversal, no absolute path out of the data dir', () => {
  assert.deepEqual([...ALLOWED_COPY], ['shopee-products.json']);
  assert.doesNotThrow(() => assertCopyList(['out/shopee-products.json']));
  for (const bad of ['src/lib/iopenmall.ts', 'scripts/import-catalog.js', 'out/diff.json', '../shopee-products.json', 'secrets.txt', 'releases/abc/shopee-products.json.sh', '/etc/shopee-products.json']) assert.throws(() => assertCopyList([bad]), /refusing to copy/, bad);
  const put = putCmd('/home/u/mall', 'catalog-mall-1');
  assert.match(put, /^mkdir -p \/home\/u\/mall\/catalog-sync\/catalog-mall-1 && cat > \/home\/u\/mall\/catalog-sync\/catalog-mall-1\/shopee-products\.json && sha256sum /);
  assert.ok(!/releases|current/.test(put), 'never into a release dir');
  assert.throws(() => putCmd('/x', 'bad id; rm -rf /'), /bad run id/);
});

test('import command: existing importer, live release, the copied file, only the changed ids; unsafe ids and empty lists are refused', () => {
  const c = importCmd('/home/u/mall/', 'catalog-mall-1', ['136877698.1', '136877698.2']);
  assert.equal(c, 'cd /home/u/mall/current && NODE_ENV=production node scripts/import-catalog.js --catalog /home/u/mall/catalog-sync/catalog-mall-1/shopee-products.json --only 136877698.1,136877698.2');
  assert.throws(() => importCmd('/a', 'r-1', ['1; rm -rf /']), /unsafe/);
  assert.throws(() => importCmd('/a', 'r-1', []), /nothing to import/);
  assert.equal(dumpCmd('/home/u/mall'), 'cd /home/u/mall/current && node -');
  assert.equal(runDir('/a/', 'r-1'), '/a/catalog-sync/r-1');
  assert.match(catalogRunId('mall', 1766000000000), /^catalog-mall-\d+$/);
});

test('live dump parsing takes the last JSON line and ignores noise', () => {
  const rows = parseDump('[load-env] ok\n{"rows":[{"item_id":"1","price":5}]}\n');
  assert.deepEqual(rows, [{ item_id: '1', price: 5 }]);
  assert.throws(() => parseDump('nothing useful\n'), /no JSON rows/);
});

test('verify: row count and the sample products (price + first image) must read back', () => {
  const sample = [{ itemId: '1', slug: 's1', price: 100, image: 'a.jpg' }, { itemId: '2', slug: 's2', price: 50, image: 'b.jpg' }, { itemId: '3', slug: 's3', price: 7, image: null }];
  const rows = [{ item_id: '1', price: 100, images: '["a.jpg","x.jpg"]' }, { item_id: '2', price: 50, images: ['b.jpg'] }, { item_id: '3', price: 7, images: '[]' }];
  assert.deepEqual(verifyReadBack({ sample, rows, minRows: 3 }), { ok: true, failures: [] });
  const bad = verifyReadBack({ sample, rows: [{ item_id: '1', price: 99, images: '["z.jpg"]' }], minRows: 3 });
  assert.equal(bad.ok, false);
  assert.equal(bad.failures.length, 5); // row count, price, image of item 1, items 2 and 3 missing
  assert.equal(minRowsAfter(1000, 12), 1012);
});

test('purge: the plan passes through unchanged as cfPurge --plan JSON; invalid JSON is refused', () => {
  const plan = { paths: ['/products/a', '/'], capped: false, total: 2 };
  assert.deepEqual(purgeArgs(JSON.stringify(plan)), ['node', 'scripts/lib/cfPurge.mjs', '--plan', JSON.stringify(plan)]);
  assert.throws(() => purgeArgs('not json'));
});

test('CLI: usage error exits 64 without touching anything; the dry-run path returns before any write step', () => {
  const r = spawnSync(process.execPath, [CLI], { encoding: 'utf8' });
  assert.equal(r.status, 64);
  const src = readFileSync(CLI, 'utf8');
  assert.ok(src.indexOf('if (!args.apply)') < src.indexOf('lockAcquireCmd(app, id, 45)'), 'dry run returns before the lock');
  assert.ok(src.indexOf('if (!args.apply)') < src.indexOf('putCmd('), 'dry run returns before the copy');
  assert.ok(!/rm -rf|DELETE|git |npm /.test(src.replace(/\/\/.*$/gm, '')), 'no destructive or build commands in the command');
});

test('SHA256SUMS pins the new kit files', () => {
  const sums = readFileSync(resolve(root, 'SHA256SUMS'), 'utf8');
  assert.match(sums, /\.\/scripts\/deploy\/catalog-sync\.mjs/);
  assert.match(sums, /\.\/scripts\/lib\/catalogSyncOps\.mjs/);
});
