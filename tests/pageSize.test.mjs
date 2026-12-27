import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assetUrls, configProblems, limitBytes, measureHtml } from '../scripts/lib/pageSize.mjs';
import { EXIT, checkFolder, checkSite, parseArgs, run } from '../scripts/checks/page-size.mjs';

const roots = [];
test.after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });
function folder(files) {
  const out = mkdtempSync(join(tmpdir(), 'page-size-'));
  roots.push(out);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), body);
  }
  return out;
}
// random bytes do not compress, so the gzip size is about the size written
const heavy = (kb) => randomBytes(kb * 1024);
const page = (extra = '') => `<!doctype html><html><head>${extra}</head><body>x</body></html>`;
const config = {
  required: ['index.html'],
  types: [{ name: 'apps', match: '^apps/', max: { htmlGzip: '12 KB', scripts: '50 KB', css: '4 KB' } }],
  otherwise: { name: 'everything else', max: { htmlGzip: '10 KB', scripts: '60 KB', css: '4 KB' } },
};

test('a folder within limits passes; over names page, measure, number, limit and type', async () => {
  const good = folder({ '_next/a.js': 'a', 'index.html': page('<script src="/_next/a.js?v=1"></script>') });
  assert.deepEqual((await checkFolder(good, config)).failures, []);
  const bad = folder({
    '_next/big.js': heavy(51),
    '_next/big.css': heavy(5),
    'index.html': page(heavy(20).toString('base64')),
    'apps/one/index.html': page('<script src="/_next/big.js"></script><link href="../../_next/big.css" rel="stylesheet">'),
  });
  const { failures } = await checkFolder(bad, config);
  assert.equal(failures.length, 3, failures.join('\n'));
  failures.sort((x, y) => Number(x.startsWith('apps/')) - Number(y.startsWith('apps/')) || 0);
  assert.match(failures[0], /^en\/index\.html: htmlGzip \d+\.\d KB, limit 10 KB \(everything else\)$/);
  assert.match(failures[1], /scripts 51\.\d KB, limit 50 KB \(apps\)/);
  assert.match(failures[2], /css 5\.\d KB, limit 4 KB \(apps\)/);
});

test('missing output never passes: no folder, no page, a required page or a named file gone', async () => {
  assert.match((await checkFolder(join(tmpdir(), 'no-such-page-size-out'), config)).failures[0], /no build output/);
  assert.equal((await checkFolder(folder({}), config)).failures.length, 2);
  const out = folder({ 'index.html': page('<script src="/_next/gone.js"></script><script src="/../outside.js"></script>') });
  assert.equal((await checkFolder(out, config)).failures.filter((f) => /not in the build output/.test(f)).length, 2);
});

test('in a folder a file named with two query strings counts once', async () => {
  const out = folder({ '_next/a.js': heavy(30), 'index.html': page('<script src="/_next/a.js?v=1"></script><script src="/_next/a.js#x"></script>') });
  const r = await checkFolder(out, config);
  assert.deepEqual(r.failures, []);
  assert.ok(r.rows[0].scripts < 31 * 1024);
});

test('which files are counted: nomodule and other sites never; prefix and preload by config', () => {
  const html = '<script src="/_next/a.js"></script><script noModule="" src="/_next/old.js"></script><script src="https://example.com/x.js"></script>'
    + '<script src="/own.js"></script><link rel="preload" as="script" href="/_next/p.js"><link rel="stylesheet" href="/a.css">';
  assert.deepEqual(assetUrls(html), { scripts: ['/_next/a.js', '/own.js'], css: ['/a.css'] });
  assert.deepEqual(assetUrls(html, { prefix: '/_next/', preload: true }), { scripts: ['/_next/a.js', '/_next/p.js'], css: [] });
});

test('the measures of one page', () => {
  const html = '<p>é</p><script type="application/ld+json">{"a":1}</script><script>var x</script>';
  const m = measureHtml(html);
  assert.equal(m.html, Buffer.byteLength(html));
  assert.equal(m.visible, m.html - '{"a":1}'.length - 'var x'.length);
  assert.equal(m.noScript, Buffer.byteLength('<p>é</p>'));
  assert.equal(m.jsonLdOffset, Buffer.byteLength('<p>é</p><script type="'));
  assert.equal(measureHtml('<p>x</p>').jsonLdOffset, null);
  assert.equal(limitBytes('15 KB'), 15360);
  assert.equal(limitBytes(600), 600);
  assert.equal(limitBytes('15kb'), null);
});

test('a config that could let a page through unchecked is refused', () => {
  assert.deepEqual(configProblems(config), []);
  const bad = (c) => configProblems(c).join('; ');
  assert.match(bad({ otherwise: { name: 'o', max: { script: '1 KB' } } }), /unknown measure "script"/);
  assert.match(bad({ otherwise: { name: 'o', max: { scripts: '1 MB' } } }), /is not a limit/);
  assert.match(bad({ otherwise: { name: 'o', max: {} } }), /no limits/);
  assert.match(bad({ otherwise: { name: 'o', max: { ownScripts: 1 } } }), /needs baselineScripts/);
  assert.match(bad({ types: config.types }), /neither pages/);
});

test('a running site: limits, warnings, JSON-LD, a page or file that is not served', async (t) => {
  const bodies = {
    '/': page('<script src="/_next/a.js"></script><script type="application/ld+json">{}</script>'),
    '/bare': page('<script src="/_next/gone.js"></script>'),
    '/_next/a.js': heavy(20),
  };
  const server = createServer((req, res) => {
    res.statusCode = req.url in bodies ? 200 : 404;
    res.end(bodies[req.url] ?? 'no');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const max = { html: 100_000, ownScripts: '15 KB', jsonLdOffset: 2000 };
  const site = { baselineScripts: 10_000, pages: [{ name: 'home', path: '/', max, warn: { scripts: '1 KB' } }, { name: 'bare', path: '/bare', max }, { name: 'gone', path: '/gone', max }] };
  const r = await checkSite(base, site);
  assert.deepEqual(r.failures, ['/bare: names /_next/gone.js, which the site does not serve', '/bare: no JSON-LD block (bare)', '/gone: answered 404 (gone)']);
  assert.match(r.warnings[0], /scripts 20\.\d KB, limit 1 KB/);
});

test('the command: exit codes, and a server it starts and stops itself', async () => {
  const dir = folder({
    'c.json': JSON.stringify({ pages: [{ name: 'home', path: '/', max: { html: 100 } }], otherwise: { name: 'o', max: { html: 100 } } }),
    'out/index.html': '<p>x</p>',
    'serve.mjs': "import { createServer } from 'node:http';\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[3], process.argv[2]);\ncreateServer((q, r) => r.end('<p>x</p>')).listen(Number(process.argv[2]), '127.0.0.1');\n",
  });
  const log = [];
  const go = (...args) => run(parseArgs(['--config', join(dir, 'c.json'), ...args]), { log: (l) => log.push(l), env: {}, waitMs: 20_000 });
  assert.equal(await go('--dir', join(dir, 'out')), EXIT.ok);
  const started = join(dir, 'port').replaceAll('\\', '/');
  assert.equal(await go('--start', `node "${join(dir, 'serve.mjs')}" {port} "${started}"`), EXIT.ok, log.join('\n'));
  const url = `http://127.0.0.1:${readFileSync(started, 'utf8')}/`;
  let gone = false;
  for (let i = 0; i < 50 && !gone; i++) {
    gone = await fetch(url).then(() => false, () => true);
    if (!gone) await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(gone, 'the server it started is stopped');
  assert.equal(await go('--dir', join(dir, 'nothing')), EXIT.over);
  assert.throws(() => parseArgs(['--config', 'c.json']), /exactly one/);
  await assert.rejects(go('--start', 'node -e 0'), /ended before it answered/);
});
