// DEPLOY-SHARED-07: the static upload against a throwaway folder instead of the host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { staticDeploy, quietWindow } from '../scripts/deploy/static-deploy.mjs';
import { runStep } from '../scripts/lib/pcDeploy.mjs';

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
  const opts = { log: (s) => lines.push(s), now: () => NOON };
  const run = (...args) => staticDeploy(['--app', 'index', '--local', host, '--allow-unpinned', ...args], opts);
  const deploy = (...extra) => run('--sha', SHA, '--from', out, '--manifest', manifest, ...extra);
  return { host, out, manifest, seal, opts, web: join(host, 'public_html'), lines, run, deploy };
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
  assert.ok(w.lines.includes('  stays  _next/static/new.js'));
  const state = JSON.parse(readFileSync(join(w.host, 'static-deploy/index/manifest.json'), 'utf8'));
  assert.equal(state.rolledBack, r.id);
  assert.equal(state.files['index.html'], createHash('sha256').update('old home').digest('hex'));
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

test('no answer from the host while writing: says UNKNOWN, names the way back, keeps the lock', async () => {
  const w = world();
  w.opts.step = async (o) => { const r = await runStep(o); return o.label === 'apply' ? { ...r, status: null, reason: 'timeout', stdout: '' } : r; };
  assert.equal((await w.deploy()).code, 1);
  const text = w.lines.join('\n');
  assert.match(text, /UNKNOWN, files may be written/);
  assert.match(text, /--rollback \d{14}-index/);
  assert.match(text, /LOCK IS LEFT IN PLACE/);
  assert.ok(existsSync(join(w.host, '.deploy-lock')));
});

test('folders made on the host are set to 755', (t) => {
  const { mkdirs } = createRequire(import.meta.url)('../scripts/deploy/static-apply.cjs');
  const root = mkdtempSync(join(tmpdir(), 'static-dirs-'));
  const chmod = t.mock.method(fs, 'chmodSync');
  mkdirs(join(root, 'a', 'b'));
  assert.deepEqual(chmod.mock.calls.map((c) => c.arguments), [[join(root, 'a'), 0o755], [join(root, 'a', 'b'), 0o755]]);
});

test('every folder the other sites own stops the run', async () => {
  for (const p of ['video/a.mp4', 'img/a.png']) {
    const w = world();
    put(w.out, { [p]: 'not ours' });
    w.seal();
    assert.equal((await w.deploy()).code, 1, p);
  }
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

// a clock that moves, so two runs get two ids
const tick = (w) => { let t = NOON; w.opts.now = () => (t += 1000); };
const noAnswer = (w) => { w.opts.step = async (o) => { const r = await runStep(o); return o.label === 'apply' ? { ...r, status: null, reason: 'timeout', stdout: '' } : r; }; };

test('after a retry, the way back without an id returns to before the first run', async () => {
  const w = world();
  tick(w);
  put(w.web, { 'about.html': 'old about' });
  put(w.out, { 'about.html': 'new about' });
  w.seal();
  assert.equal((await w.deploy()).code, 0, w.lines.join('\n'));
  put(w.web, { 'about.html': 'old about' }); // as if the first run had not got to this page
  assert.equal((await w.deploy()).code, 0, w.lines.join('\n'));
  assert.ok(w.lines.some((l) => l.includes('the first run of this release')), 'the message says which id does what');
  const back = await w.run('--rollback');
  assert.equal(back.code, 0, w.lines.join('\n'));
  assert.equal(read(w, 'index.html'), 'old home');
  assert.equal(read(w, 'about.html'), 'old about');
  assert.equal(read(w, '_next/static/new.js'), 'new', 'new files stay');
});

test('after UNKNOWN, the way back of the run that holds the lock gets through, with and without its id', async () => {
  for (const withId of [true, false]) {
    const w = world();
    tick(w);
    noAnswer(w);
    assert.equal((await w.deploy()).code, 1);
    const [, id] = w.lines.join('\n').match(/--rollback (\d{14}-index)/);
    delete w.opts.step;
    const back = await w.run('--rollback', ...(withId ? [id] : []));
    assert.equal(back.code, 0, w.lines.join('\n'));
    assert.equal(read(w, 'index.html'), 'old home');
    assert.ok(!existsSync(join(w.host, '.deploy-lock')), 'the lock is released');
  }
});

test('the lock of another run still stops the way back', async () => {
  const w = world();
  assert.equal((await w.deploy()).code, 0);
  const lock = JSON.stringify({ owner: 'index', id: '20261226999999-index', startedAt: new Date().toISOString() });
  writeFileSync(join(w.host, '.deploy-lock'), lock);
  assert.equal((await w.run('--rollback')).code, 3);
  assert.equal(read(w, 'index.html'), 'new home');
  assert.equal(readFileSync(join(w.host, '.deploy-lock'), 'utf8'), lock);
});

test('while the run that holds the lock is still writing, nothing is restored and the lock stays', async () => {
  const w = world();
  noAnswer(w);
  assert.equal((await w.deploy()).code, 1);
  delete w.opts.step;
  const [id] = readdirSync(join(w.host, 'static-deploy/index/backups'));
  writeFileSync(join(w.host, 'static-deploy/index/backups', id, 'writing'), String(process.pid));
  assert.equal((await w.run('--rollback')).code, 1);
  assert.match(w.lines.join('\n'), new RegExp(`process ${process.pid}\\).*delete .*writing`));
  assert.equal(read(w, 'index.html'), 'new home');
  assert.ok(existsSync(join(w.host, '.deploy-lock')));
});
