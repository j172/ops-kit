// End-to-end test of `catalog-sync --apply` (CATALOG-SYNC-COPY-PATH-01): the REAL command, with --local (bash instead of ssh) and a stub site in a temp folder.
// Why: v2.5.6 refused its own absolute output path, so --apply could never work; the unit tests only gave the helper a relative path and a dry run stops before that line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCopyList, dataPrPlan } from '../scripts/lib/catalogSyncOps.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(root, 'scripts/deploy/catalog-sync.mjs');
const put = (f, s) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, s); };
const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
const cleanEnv = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (/^(MSYS|CF_|CLOUDFLARE|SSH_|MALL_|PCDEPLOY_)/.test(k)) delete e[k]; return e; };

function site() {
  const dir = mkdtempSync(join(tmpdir(), 'catsync-e2e-'));
  const tree = join(dir, 'tree'), host = join(dir, 'host');
  put(join(host, 'app/db.json'), JSON.stringify([{ item_id: '1', price: 10, images: ['a'] }, { item_id: '2', price: 20, images: ['b'] }]));
  put(join(host, 'app/current/package.json'), '{}');
  put(join(host, 'app/current/scripts/import-catalog.js'), `const fs = require('fs'); const a = process.argv; const v = (n) => a[a.indexOf(n) + 1];
const only = new Set(v('--only').split(',')); const db = JSON.parse(fs.readFileSync('../db.json', 'utf8'));
for (const p of JSON.parse(fs.readFileSync(v('--catalog'), 'utf8')).list) { if (!only.has(p.id)) continue; const r = db.find((x) => x.item_id === p.id); if (r) r.price = p.price; else db.push({ item_id: p.id, price: p.price, images: p.images }); }
fs.writeFileSync('../db.json', JSON.stringify(db)); console.log('imported ' + only.size);`);
  put(join(tree, 'scripts/ops/catalog-live-dump.mjs'), `console.log(JSON.stringify({ rows: JSON.parse(require('fs').readFileSync('../db.json', 'utf8')) }));`);
  put(join(tree, 'scripts/ops/catalog-sync.mjs'), `import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
const out = process.argv[process.argv.indexOf('--out') + 1]; const w = (n, s) => writeFileSync(join(out, n), s);
w('shopee-products.json', JSON.stringify({ list: [{ id: '1', price: 11, images: ['a'] }, { id: '2', price: 20, images: ['b'] }, { id: '3', price: 30, images: ['c'] }] }));
w('diff.json', JSON.stringify({ diff: { counts: { added: 1, price: 1 }, dbOnly: [] }, sample: [{ itemId: '1', slug: 's1', price: 11, image: 'a' }, { itemId: '3', slug: 's3', price: 30, image: 'c' }] }));
w('purge-plan.json', JSON.stringify({ paths: ['/products/s1', '/products/s3'] })); w('import-ids.txt', '1,3'); console.log('catalog-sync: +1 price 1');`);
  put(join(tree, 'scripts/lib/cfPurge.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync('purged.json', process.argv[process.argv.indexOf('--plan') + 1]);`);
  mkdirSync(join(dir, 'exports'));
  execFileSync('git', ['init', '-q', tree]);
  const run = (...extra) => spawnSync(process.execPath, [CLI, '--app', 'mall', '--tree', tree, '--exports', join(dir, 'exports'), '--local', host, '--no-data-pr', ...extra],
    { encoding: 'utf8', cwd: dir, env: { ...cleanEnv(), PCDEPLOY_APP_DIR: '$HOME/app', PCDEPLOY_PATH_PREFIX: '/usr/bin', PCDEPLOY_LOG: join(dir, 'log.txt') } });
  return { dir, tree, host, run };
}

const probe = spawnSync('bash', ['-c', 'cd "$HOME" && node -v'], { encoding: 'utf8', env: { ...cleanEnv(), HOME: tmpdir() } });
const skip = probe.status === 0 ? false : 'needs a bash that can start node (Git Bash or Linux)';

test('--apply with an absolute and a relative --out: copies the one file, imports, verifies, purges, writes the marker, releases the lock', { skip }, () => {
  for (const kind of ['absolute', 'relative']) {
    const s = site();
    try {
      const out = join(s.dir, 'out');
      const dry = s.run('--out', out);
      assert.equal(dry.status, 0, dry.stdout + dry.stderr);
      assert.ok(!existsSync(join(s.host, 'app/catalog-sync')), 'a dry run copies nothing');
      assert.equal(read(join(s.host, 'app/db.json')).length, 2, 'a dry run imports nothing');
      const sha = createHash('sha256').update(readFileSync(join(out, 'diff.json'))).digest('hex');

      const wrong = s.run('--out', join(s.dir, 'out-wrong'), '--apply', '--expect-diff', '0'.repeat(64));
      assert.equal(wrong.status, 6, wrong.stdout + wrong.stderr);
      assert.equal(read(join(s.host, 'app/db.json')).length, 2, 'another diff imports nothing');

      const r = s.run('--out', kind === 'absolute' ? join(s.dir, 'out-apply') : 'out-apply', '--apply', '--expect-diff', sha);
      assert.equal(r.status, 0, kind + ': ' + r.stdout + r.stderr);
      const db = read(join(s.host, 'app/db.json'));
      assert.deepEqual(db.map((x) => [x.item_id, x.price]), [['1', 11], ['2', 20], ['3', 30]]);
      const sync = join(s.host, 'app/catalog-sync');
      const runs = readdirSync(sync).filter((n) => n !== 'last-sync.json');
      assert.equal(runs.length, 1);
      assert.deepEqual(readdirSync(join(sync, runs[0])), ['shopee-products.json'], 'only the data file reaches the host');
      assert.match(read(join(sync, 'last-sync.json')).blob, /^[0-9a-f]{40}$/);
      assert.deepEqual(read(join(s.tree, 'purged.json')).paths, ['/products/s1', '/products/s3']);
      assert.ok(!existsSync(join(s.host, '.deploy-lock')), 'the lock is released');
      assert.match(r.stdout, /APPLIED: /);
    } finally { rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('copy check: the name inside <out> passes; a file outside <out> and every absolute path stay refused', () => {
  const out = resolve('some/out');
  assert.doesNotThrow(() => assertCopyList([relative(out, join(out, 'shopee-products.json'))]));
  for (const bad of [relative(out, resolve('some/other/shopee-products.json')), relative(out, join(out, 'diff.json')), join(out, 'shopee-products.json'), 'C:\\x\\shopee-products.json', '/x/shopee-products.json']) assert.throws(() => assertCopyList([bad]), /refusing to copy/, bad);
});

test('data PR steps: the git part really pushes one commit with the one file to sync/<run id>, never to main', () => {
  const dir = mkdtempSync(join(tmpdir(), 'catsync-pr-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const bare = join(dir, 'origin.git'), tree = join(dir, 'tree'), file = join(dir, 'shopee-products.json');
    g('init', '-q', '--bare', '-b', 'main', bare); g('clone', '-q', bare, tree);
    put(join(tree, 'data/shopee-products.json'), '{"list":[]}\n'); put(join(tree, 'other.txt'), 'x\n');
    g('-C', tree, 'checkout', '-q', '-B', 'main'); g('-C', tree, 'add', '-A'); g('-C', tree, 'commit', '-q', '-m', 'base'); g('-C', tree, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    writeFileSync(file, '{"list":[1]}\n');
    const before = g('-C', bare, 'rev-parse', 'main');
    const plan = dataPrPlan({ runId: 'catalog-mall-1', date: '2026-12-22', summary: 's', worktree: join(dir, 'wt'), file });
    for (const [cmd, a] of plan.steps) { if (cmd === 'copy') copyFileSync(a[0], a[1]); else if (cmd === 'git') g('-C', tree, ...a); }
    g('-C', tree, ...plan.cleanup[1]);
    assert.equal(g('-C', bare, 'rev-parse', 'main'), before, 'main did not move');
    assert.equal(g('-C', bare, 'diff', '--name-only', 'main', 'sync/catalog-mall-1'), 'data/shopee-products.json');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// CATALOG-SYNC-FIX-02: a newer MUSE price is kept and counted, a changed row that did not take its price stops the run.
const applyWith = (s, { keep }) => {
  put(join(s.tree, 'scripts/ops/catalog-sync.mjs'), `import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
const out = process.argv[process.argv.indexOf('--out') + 1]; const w = (n, x) => writeFileSync(join(out, n), x);
w('shopee-products.json', JSON.stringify({ list: [{ id: '1', price: 11, images: ['a'] }] }));
w('diff.json', JSON.stringify({ exportedAt: '2026-12-22T09:00:00+08:00', diff: { counts: { added: 0, price: 1 }, dbOnly: [], addedIds: [] }, sample: [{ itemId: '1', slug: 's1', price: 11, stock: undefined, image: 'a' }] }));
w('purge-plan.json', JSON.stringify({ paths: ['/products/s1'] })); w('import-ids.txt', '1'); console.log('catalog-sync: price 1');`);
  // an importer that keeps the stored price; with keep, MUSE observed it after the export
  put(join(s.host, 'app/current/scripts/import-catalog.js'), `const fs = require('fs'); const db = JSON.parse(fs.readFileSync('../db.json', 'utf8'));
if (!process.argv.includes('--exported-at')) process.exit(1);
if (${keep}) db[0].price_observed_at = '2026-12-22 05:00:00';
fs.writeFileSync('../db.json', JSON.stringify(db)); console.log('imported 1');`);
  return s.run('--out', join(s.dir, 'out'), '--apply');
};

test('--apply: a price MUSE observed after the export is kept and counted, not a failure', { skip }, () => {
  const s = site();
  try {
    const r = applyWith(s, { keep: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /rows that keep a newer MUSE price or stock: 1/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('--apply: a changed row that did not take its price stops the run before the purge', { skip }, () => {
  const s = site();
  try {
    const r = applyWith(s, { keep: false });
    assert.equal(r.status, 9, r.stdout + r.stderr);
    assert.match(r.stdout, /1 price 10 != 11/);
    assert.ok(!existsSync(join(s.tree, 'purged.json')), 'no purge');
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});
