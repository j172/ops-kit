// End to end (--local, bash instead of ssh, stub site): a long id list reaches the importer whole, and a partial import leaves the marker behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'scripts/deploy/catalog-sync.mjs');
const put = (f, s) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, s); };
const cleanEnv = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (/^(MSYS|CF_|CLOUDFLARE|SSH_|MALL_|PCDEPLOY_)/.test(k)) delete e[k]; return e; };
const probe = spawnSync('bash', ['-c', 'cd "$HOME" && node -v'], { encoding: 'utf8', env: { ...cleanEnv(), HOME: tmpdir() } });
const skip = probe.status === 0 ? false : 'needs a bash that can start node (Git Bash or Linux)';
const COUNT = 600; // about 13 KB of ids: over the inline limit

/** The stub importer: `before` runs before it writes anything, `after` once it has checked and written its ids. */
function apply(after, before = '') {
  const dir = mkdtempSync(join(tmpdir(), 'catsync-list-'));
  const tree = join(dir, 'tree'), host = join(dir, 'host');
  put(join(host, 'app/db.json'), '[]');
  put(join(host, 'app/current/package.json'), '{}');
  put(join(host, 'app/current/scripts/import-catalog.js'), `const fs = require('fs'); const v = (n) => process.argv[process.argv.indexOf(n) + 1];
const only = v('--only').split(',');
${before}
if (only.length !== Number(v('--expect'))) { console.error('got ' + only.length + ' ids; nothing written'); process.exit(1); }
fs.writeFileSync('../db.json', JSON.stringify(only.map((id) => ({ item_id: id, price: 1, images: [] })))); console.log('imported ' + only.length);
${after}`);
  put(join(tree, 'scripts/ops/catalog-live-dump.mjs'), `console.log(JSON.stringify({ rows: JSON.parse(require('fs').readFileSync('../db.json', 'utf8')) }));`);
  put(join(tree, 'scripts/ops/catalog-sync.mjs'), `import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
const out = process.argv[process.argv.indexOf('--out') + 1]; const w = (n, s) => writeFileSync(join(out, n), s);
const ids = Array.from({ length: ${COUNT} }, (_, i) => '123456789.' + (10000000000 + i));
w('shopee-products.json', JSON.stringify({ list: [] }));
w('diff.json', JSON.stringify({ diff: { counts: { added: ${COUNT} }, dbOnly: [] }, sample: [] }));
w('purge-plan.json', JSON.stringify({ paths: ['/products'] })); w('import-ids.txt', ids.join(',')); console.log('catalog-sync: +${COUNT}');`);
  put(join(tree, 'scripts/lib/cfPurge.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync('purged.json', 'yes');`);
  mkdirSync(join(dir, 'exports'));
  execFileSync('git', ['init', '-q', tree]);
  const r = spawnSync(process.execPath, [CLI, '--app', 'mall', '--tree', tree, '--exports', join(dir, 'exports'), '--local', host, '--no-data-pr', '--out', join(dir, 'out'), '--apply'],
    { encoding: 'utf8', cwd: dir, env: { ...cleanEnv(), PCDEPLOY_APP_DIR: '$HOME/app', PCDEPLOY_PATH_PREFIX: '/usr/bin', PCDEPLOY_LOG: join(dir, 'log.txt') } });
  return {
    r,
    rows: JSON.parse(readFileSync(join(host, 'app/db.json'), 'utf8')).length,
    importLog: readFileSync(join(dir, 'out/import.log'), 'utf8'),
    marked: existsSync(join(host, 'app/catalog-sync/last-sync.json')),
    purged: existsSync(join(tree, 'purged.json')),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('--apply: a long list arrives whole over stdin and the import output is kept', { skip }, () => {
  const s = apply('');
  try {
    assert.equal(s.r.status, 0, s.r.stdout + s.r.stderr);
    assert.equal(s.rows, COUNT);
    assert.match(s.importLog, new RegExp(`imported ${COUNT}`));
    assert.ok(s.marked && s.purged);
  } finally { s.done(); }
});

test('--apply: an import that fails after writing leaves the marker, and does not purge', { skip }, () => {
  const s = apply(`console.error('partial import: 1 row failed'); process.exit(1);`);
  try {
    assert.equal(s.r.status, 8, s.r.stdout + s.r.stderr);
    assert.match(s.r.stdout, /MAY BE PARTLY CHANGED/);
    assert.match(s.importLog, /1 row failed/);
    assert.ok(s.marked, 'the deploy guard knows');
    assert.ok(!s.purged);
  } finally { s.done(); }
});

test('--apply: a refused list writes nothing and leaves no marker', { skip }, () => {
  const s = apply('', `console.error('listed ids missing; nothing written'); process.exit(1);`);
  try {
    assert.equal(s.r.status, 8, s.r.stdout + s.r.stderr);
    assert.equal(s.rows, 0);
    assert.ok(!s.marked && !s.purged);
  } finally { s.done(); }
});
