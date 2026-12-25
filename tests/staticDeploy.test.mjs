// DEPLOY-SHARED-07: the static upload against a throwaway folder instead of the host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { staticDeploy, quietWindow } from '../scripts/deploy/static-deploy.mjs';

const SHA = 'a'.repeat(40);
const NOON = Date.parse('2026-12-26T00:30:00Z'); // 08:30 Taipei
const put = (root, files) => { for (const [p, body] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), body); } };
const tree = (root, rel = '') => readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(root, `${rel}${e.name}/`) : [`${rel}${e.name}`])).sort();

function world() {
  const host = mkdtempSync(join(tmpdir(), 'static-host-'));
  const out = mkdtempSync(join(tmpdir(), 'static-out-'));
  put(join(host, 'public_html'), {
    'index.html': 'old home', 'sw.js': 'off', 'same.txt': 'same', '_next/static/old.js': 'old build stays',
    'blog/index.php': 'blog', 's/index.php': 'links', '.htaccess': 'server rules', 'api/settings.php': 'host only',
  });
  put(out, {
    'index.html': 'new home', 'sw.js': 'off', 'same.txt': 'same', '_next/static/new.js': 'new', 'en/index.html': 'en',
    'en/__next.!KHJvb3Qp/a (1)[2].txt': 'odd name',
  });
  const manifest = join(mkdtempSync(join(tmpdir(), 'static-man-')), 'manifest.tsv');
  const seal = () => writeFileSync(manifest, tree(out).map((p) => { const b = readFileSync(join(out, p)); return `${createHash('sha256').update(b).digest('hex')}\t${b.length}\t${p}\n`; }).join(''));
  seal();
  const lines = [];
  const run = (...args) => staticDeploy(['--app', 'index', '--local', host, '--allow-unpinned', ...args], { log: (s) => lines.push(s), now: () => NOON });
  const deploy = (...extra) => run('--sha', SHA, '--from', out, '--manifest', manifest, ...extra);
  return { host, out, manifest, seal, web: join(host, 'public_html'), lines, run, deploy };
}
const read = (w, p) => readFileSync(join(w.web, p), 'utf8');

test('dry run lists exactly what would be written and writes nothing', async () => {
  const w = world();
  const before = tree(w.host);
  const r = await w.deploy('--dry-run');
  assert.equal(r.code, 0);
  assert.deepEqual(r.create, ['_next/static/new.js', 'en/__next.!KHJvb3Qp/a (1)[2].txt', 'en/index.html']);
  assert.deepEqual(r.change, ['index.html']);
  assert.deepEqual(tree(w.host), before);
});

test('writes assets first and the entry page last, keeps everything else, and the way back restores', async () => {
  const w = world();
  const r = await w.deploy();
  assert.equal(r.code, 0, w.lines.join('\n'));
  assert.equal(r.written, 4);
  assert.equal(read(w, 'index.html'), 'new home');
  assert.equal(read(w, 'en/__next.!KHJvb3Qp/a (1)[2].txt'), 'odd name');
  for (const [p, body] of [['blog/index.php', 'blog'], ['s/index.php', 'links'], ['.htaccess', 'server rules'], ['api/settings.php', 'host only'], ['_next/static/old.js', 'old build stays']]) assert.equal(read(w, p), body, p);
  assert.equal(readFileSync(join(w.host, 'static-deploy/index/backups', r.id, 'files/index.html'), 'utf8'), 'old home');
  assert.ok(!existsSync(join(w.host, '.deploy-lock')), 'the lock is released');
  assert.ok(!tree(w.web).some((p) => p.includes('.tmp-')));
  const back = await w.run('--rollback');
  assert.equal(back.code, 0, w.lines.join('\n'));
  assert.equal(read(w, 'index.html'), 'old home');
  assert.equal(read(w, '_next/static/new.js'), 'new', 'new files stay');
});

test('a protected path in the build stops the whole run', async () => {
  for (const p of ['blog/index.php', 's/x.php', '.well-known/a', 'api/secrets.php', '.htaccess', 'en/.htaccess.bak']) {
    const w = world();
    put(w.out, { [p]: 'not ours' });
    w.seal();
    assert.equal((await w.deploy()).code, 1, p);
    assert.equal(read(w, 'index.html'), 'old home', p);
  }
});

test('a folder that differs from its manifest is not sent', async () => {
  const w = world();
  put(w.out, { 'index.html': 'changed after the manifest' });
  assert.equal((await w.deploy()).code, 5);
  assert.equal(read(w, 'index.html'), 'old home');
});

test('a held deploy lock stops the write and is left alone', async () => {
  const w = world();
  const lock = JSON.stringify({ owner: 'mall', id: 'x', startedAt: new Date().toISOString() });
  writeFileSync(join(w.host, '.deploy-lock'), lock);
  assert.equal((await w.deploy()).code, 3);
  assert.equal(read(w, 'index.html'), 'old home');
  assert.equal(readFileSync(join(w.host, '.deploy-lock'), 'utf8'), lock);
});

test('refuses: a target that is a folder, a wrong sha form, an unfinished build, and the quiet times', async () => {
  const w = world();
  mkdirSync(join(w.web, 'en/index.html'), { recursive: true });
  assert.equal((await w.deploy()).code, 1);
  assert.equal(read(w, 'index.html'), 'old home');
  assert.equal((await w.run('--sha', 'abc', '--from', w.out, '--manifest', w.manifest)).code, 64);
  assert.equal((await w.run('--sha', SHA, '--from', mkdtempSync(join(tmpdir(), 'empty-')), '--manifest', w.manifest)).code, 5);
  for (const [utc, quiet] of [['21:54', false], ['21:55', true], ['22:24', true], ['22:25', false], ['04:55', true], ['05:10', false]]) {
    assert.equal(quietWindow(Date.parse(`2026-12-25T${utc}:00Z`)), quiet, utc);
  }
});
