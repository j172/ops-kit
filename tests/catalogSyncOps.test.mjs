// Tests for scripts/lib/catalogSyncOps.mjs and the guards of scripts/deploy/catalog-sync.mjs (CATALOG-DATA-SYNC-01). Plain node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs, assertCopyList, assertLockHeld, putCmd, importCmd, dumpCmd, pathPrefixCmd, markerPath, readMarkerCmd, writeMarkerCmd, makeMarker, parseMarker, guardVerdict, dataPrPlan, parseDump, verifyReadBack, minRowsAfter, purgeArgs, catalogRunId, runDir, ALLOWED_COPY } from '../scripts/lib/catalogSyncOps.mjs';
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
  const PFX = '$HOME/.nvm/versions/node/v22.23.4/bin';
  const c = importCmd('/home/u/mall/', 'catalog-mall-1', ['136877698.1', '136877698.2'], PFX);
  assert.equal(c, 'export PATH="$HOME/.nvm/versions/node/v22.23.4/bin:$PATH" && cd /home/u/mall/current && NODE_ENV=production node scripts/import-catalog.js --catalog /home/u/mall/catalog-sync/catalog-mall-1/shopee-products.json --only 136877698.1,136877698.2');
  assert.throws(() => importCmd('/a', 'r-1', ['1; rm -rf /'], PFX), /unsafe/);
  assert.throws(() => importCmd('/a', 'r-1', [], PFX), /nothing to import/);
  assert.equal(dumpCmd('/home/u/mall', PFX), 'export PATH="$HOME/.nvm/versions/node/v22.23.4/bin:$PATH" && cd /home/u/mall/current && node -');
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

test('host node: every remote node call gets the PATH_PREFIX first; a missing or unsafe prefix is refused (SA2 finding)', () => {
  assert.equal(pathPrefixCmd('/opt/node22/bin'), 'export PATH="/opt/node22/bin:$PATH" && ');
  assert.throws(() => pathPrefixCmd(''), /PATH_PREFIX is required/);
  assert.throws(() => pathPrefixCmd(undefined), /PATH_PREFIX is required/);
  for (const bad of ['/a"; rm -rf /', '/a$(id)', '/a`id`', '/a;b', '/a\\b']) assert.throws(() => pathPrefixCmd(bad), /characters/, bad);
  assert.throws(() => dumpCmd('/home/u/mall'), /PATH_PREFIX is required/);
  assert.throws(() => importCmd('/home/u/mall', 'r-1', ['1']), /PATH_PREFIX is required/);
  const src = readFileSync(CLI, 'utf8');
  assert.ok(!/dumpCmd\(appDir\)|importCmd\(appDir, runId, importIds\)/.test(src), 'the command always passes the prefix');
  assert.match(src, /env_map\.PATH_PREFIX/);
});

const BLOB = 'a'.repeat(40), OTHER = 'b'.repeat(40);

test('drift guard: no marker = deploy ok; marker blob in the tree history = ok; otherwise refused with the data-PR instruction (CATALOG-SYNC-REPO-PR-01)', () => {
  assert.equal(guardVerdict({ marker: null, treeBlobs: [OTHER] }).ok, true);
  const m = parseMarker(makeMarker({ runId: 'catalog-mall-1', blob: BLOB, at: '2026-12-22T01:00:00Z', rows: 3 }));
  assert.equal(guardVerdict({ marker: m, treeBlobs: [OTHER, BLOB] }).ok, true, 'a later data change on top of the synced file is fine');
  const bad = guardVerdict({ marker: m, treeBlobs: [OTHER] });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /merge its data PR first/);
  assert.match(bad.reason, /--allow-unsynced-catalog "<reason>"/);
  assert.equal(parseMarker(''), null);
  assert.equal(parseMarker('{"blob":"nope"}'), null);
  assert.throws(() => makeMarker({ runId: 'r', blob: 'nope', at: 'x', rows: 1 }), /blob sha/);
});

test('marker commands live under the catalog-sync dir, written atomically; reading never fails the deploy when absent', () => {
  assert.equal(markerPath('/h/mall/'), '/h/mall/catalog-sync/last-sync.json');
  assert.match(readMarkerCmd('/h/mall'), /\|\| true$/);
  assert.equal(writeMarkerCmd('/h/mall'), 'mkdir -p /h/mall/catalog-sync && cat > /h/mall/catalog-sync/last-sync.json.tmp && mv /h/mall/catalog-sync/last-sync.json.tmp /h/mall/catalog-sync/last-sync.json');
});

test('data PR plan: a throwaway worktree off origin/main, ONE data file, a catalog-sync/<run> branch (never main), gh pr create; cleanup removes the worktree without --force', () => {
  const p = dataPrPlan({ runId: 'catalog-mall-1766000000', date: '2026-12-22', summary: 'x', worktree: '/t/wt', file: '/o/shopee-products.json' });
  assert.equal(p.branch, 'sync/catalog-mall-1766000000');
  const flat = p.steps.map(([c, a]) => [c, ...a].join(' '));
  assert.ok(flat.some((l) => l === 'git worktree add -q --detach /t/wt origin/main'));
  assert.ok(flat.some((l) => l === 'git -C /t/wt add data/shopee-products.json'), 'only the one data file is added');
  assert.ok(flat.some((l) => l.includes('push -q origin HEAD:refs/heads/sync/catalog-mall-1766000000')));
  assert.ok(!flat.some((l) => /HEAD:(refs\/heads\/)?main\b/.test(l) || /--force|-f /.test(l)), 'no push to main, no force');
  assert.ok(flat.some((l) => l.startsWith('gh pr create --base main --head sync/catalog-mall-1766000000 --label catalog-sync ')), 'labelled catalog-sync');
  assert.ok(flat.some((l) => l.startsWith('gh label create catalog-sync ')), 'the label is created first so gh pr create cannot fail on it');
  const body = p.steps.find(([c, a]) => c === 'gh' && a[0] === 'pr')[1].at(-1);
  assert.match(body, /Run id: catalog-mall-1766000000/);
  assert.match(body, /Applied diff: x/);
  assert.deepEqual(p.cleanup, ['git', ['worktree', 'remove', '/t/wt']]);
  assert.throws(() => dataPrPlan({ runId: 'bad; id', date: 'd', summary: 's', worktree: 'w', file: 'f' }), /bad run id/);
});

test('wiring: pc-deploy checks the guard before the lock and the mall app opts in; the command writes the marker after the import and opens the data PR; unpinned runs are loud', () => {
  const dep = readFileSync(resolve(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8');
  assert.ok(dep.indexOf('catalog-sync guard:') > 0 && dep.indexOf('catalog-sync guard:') < dep.indexOf("sshRun('lock'"), 'guard runs before the lock');
  assert.match(dep, /allow-unsynced-catalog/);
  assert.match(dep, /needs a reason/, 'the override needs a logged reason');
  assert.match(dep, /summary\.unsynced_catalog = why/);
  assert.match(dep, /UNPINNED OPS-KIT/);
  const cfg = JSON.parse(readFileSync(resolve(root, 'scripts/deploy/apps/mall.json'), 'utf8'));
  assert.equal(cfg.catalog_sync_guard.file, 'data/shopee-products.json');
  const health = JSON.parse(readFileSync(resolve(root, 'scripts/deploy/apps/health.json'), 'utf8'));
  assert.equal(health.catalog_sync_guard, undefined, 'health is untouched');
  const cs = readFileSync(CLI, 'utf8');
  assert.ok(cs.indexOf("sshRun('write marker'") > cs.indexOf("sshRun('import'"), 'marker is written after the import');
  assert.match(cs, /DATA PR OPENED/);
  assert.match(cs, /UNPINNED OPS-KIT/);
  assert.ok(parseArgs(['--tree', 'T', '--exports', 'E', '--no-data-pr']).args.noDataPr);
});

test('no sync ever ran: the host marker file is absent (cat prints nothing, exit 0) -> parseMarker null -> the mall deploy is NOT blocked, even with an empty tree history', () => {
  assert.equal(parseMarker(''), null);
  assert.equal(parseMarker('\n'), null);
  assert.equal(guardVerdict({ marker: parseMarker(''), treeBlobs: [] }).ok, true);
  assert.match(readMarkerCmd('/h/mall'), /2>\/dev\/null \|\| true$/, 'a missing file must not make ssh exit non-zero (pc-deploy fails on a non-zero read)');
});
