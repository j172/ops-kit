import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const script = path.resolve('scripts/deploy/remote-release.sh');
const bash = (args: string[], env: Record<string, string> = {}, cwd?: string) =>
  spawnSync('bash', args, { encoding: 'utf8', cwd, env: { ...process.env, ...env } });

test('remote-release.sh parses (bash -n)', () => {
  assert.equal(bash(['-n', script]).status, 0);
});

test('unknown mode prints usage, exit 64', () => {
  const r = bash([script, 'bogus'], { SITE: 'mall', SHA: 'abc' });
  assert.equal(r.status, 64);
  assert.match(r.stderr, /usage/);
});

test('SITE and SHA are required', () => {
  assert.notEqual(bash([script, 'remote', 'x'], { SITE: '', SHA: '' }).status, 0);
});

test('remote: sha256 mismatch fails before touching current and writes status.json', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'rel-'));
  mkdirSync(path.join(base, 'incoming'));
  const copy = path.join(base, 'incoming', 'remote-release.sh');
  copyFileSync(script, copy);
  const archive = path.join(base, 'incoming', 'mall-abc.tar.gz');
  writeFileSync(archive, 'not a real archive');
  writeFileSync(archive + '.sha256', '0'.repeat(64) + '\n');
  const r = bash([copy, 'remote', archive], { SITE: 'mall', SHA: 'abc' }, base);
  if (r.error || /flock: command not found|not found/.test(r.stderr)) return; // no flock on this host (Windows)
  assert.equal(r.status, 4);
  const st = JSON.parse(readFileSync(path.join(base, 'status.json'), 'utf8'));
  assert.equal(st.result, 'failed');
  assert.match(st.note, /sha256 mismatch/);
});

// ---- fixture tests (POSIX only: need bash, flock, tar, sha256sum; skipped elsewhere) ----
import { chmodSync, existsSync, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const symlinks = (() => { const d = mkdtempSync(path.join(tmpdir(), 'sl-')); return spawnSync('bash', ['-c', 'ln -s a b'], { cwd: d }).status === 0 && lstatSync(path.join(d, 'b')).isSymbolicLink(); })();
const hasTools = symlinks && ['tar', 'sha256sum', 'node'].every((t) => spawnSync('bash', ['-c', `command -v ${t}`]).status === 0);
const fx = { skip: hasTools ? false : 'needs real symlinks + tar + sha256sum (Linux or Git Bash with symlink rights)' };

const posix = (p: string) => p.replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase()).replace(/\\/g, '/');
function stub(dir: string, name: string, body: string) {
  const f = path.join(dir, name);
  writeFileSync(f, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(f, 0o755);
}

/** Builds BASE with incoming/, fake bin (pm2, curl, npm) and an archive for `sha`. */
function fixture(sha: string, base = mkdtempSync(path.join(tmpdir(), 'rel-fx-'))) {
  const bin = path.join(base, 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(base, 'incoming'), { recursive: true });
  copyFileSync(script, path.join(base, 'incoming', 'remote-release.sh'));
  // fake pm2: logs every call with PM2_HOME; jlist reports cwd of `current` unless FAKE_PM2_CWD is set (stale cwd)
  stub(bin, 'pm2', `echo "$PM2_HOME :: $*" >> "$FAKE_LOG"
if [ "$1" = jlist ]; then
  cwd="\${FAKE_PM2_CWD:-$(readlink -f "$FAKE_BASE/current")}"
  node -e 'console.log(JSON.stringify([{name:process.argv[1],pm2_env:{status:"online",pm_uptime:Date.now(),pm_cwd:process.argv[2]}}]))' "$FAKE_APP" "$cwd"
fi`);
  stub(bin, 'curl', `echo "curl $*" >> "$FAKE_LOG"; [ "\${FAKE_CURL_FAIL_PORT:-}" != "" ] && case "$*" in *":$FAKE_CURL_FAIL_PORT/"*) exit 22;; esac; exit 0`);
  stub(bin, 'flock', 'exit 0'); // single process per test; the lock itself is not under test
  stub(bin, 'npm', `echo "npm $*" >> "$FAKE_LOG"; mkdir -p node_modules/.fake`);
  const src = mkdtempSync(path.join(tmpdir(), 'rel-src-'));
  writeFileSync(path.join(src, 'package-lock.json'), `{"sha":"${sha}"}`);
  writeFileSync(path.join(src, 'ecosystem.config.cjs'), 'module.exports={}');
  const name = `mall-${sha}.tar.gz`;
  const archive = path.join(base, 'incoming', name);
  const makeArchive = () => {
    execFileSync('tar', ['--force-local', '-czf', archive, '-C', src, '.']);
    const h = createHash('sha256').update(readFileSync(archive)).digest('hex');
    writeFileSync(archive + '.sha256', h + '\n');
  };
  makeArchive();
  const log = path.join(base, 'fake.log');
  writeFileSync(log, '');
  const run = (extra: Record<string, string> = {}) => {
    const arch = extra.__archive ?? archive; delete extra.__archive;
    return bash([posix(path.join(base, 'incoming', 'remote-release.sh')), 'remote', posix(arch)], {
      SITE: 'mall', SHA: sha, APP_NAME: 'mall', PATH: `${posix(bin)}:/usr/bin:/bin:${process.env.PATH}`, FAKE_LOG: posix(log), FAKE_BASE: posix(base), FAKE_APP: 'mall',
      PM2_HOME: '', MIGRATE_CMD: 'true', START_CMD: 'true', HEALTH_TRIES: '1', HEALTH_SLEEP: '0', SETTLE_SLEEP: '0', NPM_POLL: '0.1', NPM_WAIT: '20',
      HOME: posix(base), ...extra,
    }, base);
  };
  const status = () => JSON.parse(readFileSync(path.join(base, 'status.json'), 'utf8'));
  return { base, log, run, status, makeArchive, readLog: () => readFileSync(log, 'utf8') };
}

test('fix 3: check-status accepts only this SHA with result ok (stale file ignored)', () => {
  const d = mkdtempSync(path.join(tmpdir(), 'st-'));
  const f = path.join(d, 's.json');
  const check = () => bash([script, 'check-status', f], { SITE: 'mall', SHA: 'new1' }).status;
  writeFileSync(f, '{"site":"mall","sha":"old0","result":"ok","note":"","at":"x"}');
  assert.notEqual(check(), 0, 'old release ok must not count');
  writeFileSync(f, '{"site":"mall","sha":"new1","result":"failed","note":"","at":"x"}');
  assert.notEqual(check(), 0);
  writeFileSync(f, '{"site":"mall","sha":"new1","result":"ok","note":"","at":"x"}');
  assert.equal(check(), 0);
});

test('happy path: first release switches, PM2_HOME is per site, spare boot is dry-run, npm install (not ci) runs', fx, () => {
  const f = fixture('aaa1');
  const r = f.run();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(f.status().result, 'ok');
  assert.equal(f.status().sha, 'aaa1');
  assert.equal(readFileSync(path.join(f.base, 'current', 'package-lock.json'), 'utf8').includes('aaa1'), true);
  const log = f.readLog();
  assert.match(log, /\.pm2-mall :: delete mall/);
  assert.match(log, /\.pm2-mall :: start ecosystem\.config\.cjs --only mall/);
  assert.doesNotMatch(log, /npm ci/);
  assert.match(log, /npm install --omit=dev --maxsockets=1/);
});

test('fix 6: re-running the same SHA does not nest node_modules/node_modules', fx, () => {
  const f = fixture('bbb1');
  assert.equal(f.run().status, 0);
  f.makeArchive(); // first run removed the archive
  assert.equal(f.run().status, 0);
  assert.equal(existsSync(path.join(f.base, 'releases', 'bbb1', 'node_modules', 'node_modules')), false);
  assert.equal(f.status().result, 'ok');
});

test('fix 4: stale pm_cwd after the switch triggers rollback to the previous release', fx, () => {
  const f = fixture('ccc1');
  assert.equal(f.run().status, 0);
  // second release with a different lockfile, PM2 reporting the OLD cwd
  const f2 = fixture('ccc2', f.base);
  const r = f2.run({ FAKE_PM2_CWD: '/somewhere/old' });
  assert.equal(r.status, 7, r.stderr + r.stdout);
  assert.equal(f2.status().result, 'rolled-back');
  assert.equal(f2.status().sha, 'ccc2');
  assert.match(readFileSync(path.join(f.base, 'current', 'package-lock.json'), 'utf8'), /ccc1/);
  assert.equal(existsSync(path.join(f.base, 'status.json.done')), true);
});

test('fix 3: failed health after the switch keeps the verdict (EXIT trap does not overwrite with failed)', fx, () => {
  const f = fixture('ddd1');
  assert.equal(f.run().status, 0);
  const f2 = fixture('ddd2', f.base);
  // spare port 3390 healthy, live port 3300 unhealthy
  const r = f2.run({ FAKE_CURL_FAIL_PORT: '3300' });
  assert.equal(r.status, 7, r.stderr + r.stdout);
  assert.equal(f2.status().result, 'rolled-back');
});

test('first release with failed health ends failed (not ok) and exit 7', fx, () => {
  const f = fixture('eee1');
  const r = f.run({ FAKE_CURL_FAIL_PORT: '3300' });
  assert.equal(r.status, 7);
  assert.equal(f.status().result, 'failed');
});

test('spare boot failure leaves current untouched', fx, () => {
  const f = fixture('fff1');
  assert.equal(f.run().status, 0);
  const f2 = fixture('fff2', f.base);
  const r = f2.run({ FAKE_CURL_FAIL_PORT: '3390' });
  assert.equal(r.status, 6);
  assert.match(readFileSync(path.join(f.base, 'current', 'package-lock.json'), 'utf8'), /fff1/);
  assert.equal(f2.status().result, 'failed');
});

test('fix 2: spare-port boot env disables every publishing channel (static check on the script)', () => {
  const s = readFileSync(script, 'utf8');
  for (const v of ['SOCIAL_DRY_RUN=1', 'MALL_TG_PUBLIC_ENABLED=0', 'MALL_FB_ENABLED=0', 'MALL_IG_ENABLED=0', 'MALL_THREADS_ENABLED=0', 'MALL_DISCORD_ENABLED=0', 'MALL_LINE_DIGEST_ENABLED=0']) {
    assert.ok(s.includes(v), v);
  }
  assert.doesNotMatch(s, /npm ci --/);
});

// ---- cutover parts: state FILE links and POST_SWITCH_CMD ----
test('state file links: a .json target becomes an empty FILE in shared/ (never a directory) and the release symlinks to it', fx, () => {
  const f = fixture('ggg1');
  const r = f.run({ SHARED_LINKS: 'logs:logs sync-output.json:state/sync-output.json .package-lock.sha256:state/.package-lock.sha256' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  for (const n of ['sync-output.json', '.package-lock.sha256']) {
    assert.equal(lstatSync(path.join(f.base, 'shared', 'state', n)).isFile(), true, n);
    assert.equal(lstatSync(path.join(f.base, 'releases', 'ggg1', n)).isSymbolicLink(), true, n);
  }
});

test('state file links: an existing state file keeps its content across releases', fx, () => {
  const f = fixture('hhh1');
  const links = { SHARED_LINKS: 'sync-output.json:state/sync-output.json' };
  assert.equal(f.run(links).status, 0);
  writeFileSync(path.join(f.base, 'shared', 'state', 'sync-output.json'), '{"keep":1}');
  const f2 = fixture('hhh2', f.base);
  assert.equal(f2.run(links).status, 0);
  assert.equal(readFileSync(path.join(f.base, 'releases', 'hhh2', 'sync-output.json'), 'utf8'), '{"keep":1}');
});

test('POST_SWITCH_CMD: empty runs nothing; passing leaves no note; failing keeps current switched, result ok, with a note', fx, () => {
  const a = fixture('iii1');
  assert.equal(a.run().status, 0);
  assert.equal(existsSync(path.join(a.base, 'shared', 'logs', 'post-switch-iii1.log')), false);

  const b = fixture('jjj1');
  assert.equal(b.run({ POST_SWITCH_CMD: 'echo "$SHA in $(basename "$PWD")"' }).status, 0);
  assert.equal(b.status().result, 'ok');
  assert.doesNotMatch(b.status().note, /post-switch/);
  assert.match(readFileSync(path.join(b.base, 'shared', 'logs', 'post-switch-jjj1.log'), 'utf8'), /jjj1 in jjj1/);

  const c = fixture('kkk1');
  assert.equal(c.run({ POST_SWITCH_CMD: 'exit 3' }).status, 0);
  assert.equal(c.status().result, 'ok');
  assert.equal(c.status().note, 'ok; post-switch failed rc=3');
  assert.match(readFileSync(path.join(c.base, 'current', 'package-lock.json'), 'utf8'), /kkk1/);
});

test('client forwards per-site knobs generically; boot test execs the server with SPARE_ENV (health needs its own list, PATH_PREFIX, MIGRATE_CMD)', () => {
  const src = readFileSync(path.resolve('scripts/deploy/remote-release.sh'), 'utf8');
  assert.match(src, /for v in MIGRATE_CMD KEEP_RELEASES PATH_PREFIX SPARE_ENV/);
  assert.ok(!/for v in [^;]*PM2_HOME/.test(src), 'PM2_HOME must not be forwarded (the client default is the PC home)');
  assert.match(src, /exec env PORT="\$SPARE_PORT" NODE_ENV=production \$SPARE_ENV/);
  assert.match(src, /PATH_PREFIX/);
});

test('remote accepts a pre-synced directory instead of a tarball (large image trees upload as an rsync delta)', () => {
  const src = readFileSync(script, 'utf8');
  assert.match(src, /\[ -f "\$ARCHIVE" \] \|\| \[ -d "\$ARCHIVE" \]/);
  assert.match(src, /mv "\$ARCHIVE" "\$rel"/);
});

test('happy path with a pre-synced directory instead of a tarball', fx, () => {
  const f = fixture('dir1');
  const dir = path.join(f.base, 'incoming', 'mall-dir1-tree');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package-lock.json'), '{"sha":"dir1"}');
  writeFileSync(path.join(dir, 'ecosystem.config.cjs'), 'module.exports={}');
  const r = f.run({ __archive: posix(dir) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.status().result, 'ok');
  assert.ok(existsSync(path.join(f.base, 'releases', 'dir1', 'package-lock.json')));
  assert.ok(!existsSync(dir), 'the pre-synced tree is moved into releases/');
});

test('old .next/static chunks of the previous release stay in the new release (hardlinked, no overwrite)', fx, () => {
  const f1 = fixture('chk1');
  const r1 = f1.run();
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  mkdirSync(path.join(f1.base, 'releases', 'chk1', '.next', 'static', 'chunks'), { recursive: true });
  writeFileSync(path.join(f1.base, 'releases', 'chk1', '.next', 'static', 'chunks', 'old-abc.js'), 'old');
  const dir = path.join(f1.base, 'incoming', 'mall-chk2-tree');
  mkdirSync(path.join(dir, '.next', 'static', 'chunks'), { recursive: true });
  writeFileSync(path.join(dir, 'package-lock.json'), '{"sha":"chk1"}');
  writeFileSync(path.join(dir, 'ecosystem.config.cjs'), 'module.exports={}');
  writeFileSync(path.join(dir, '.next', 'static', 'chunks', 'new-def.js'), 'new');
  const r2 = f1.run({ __archive: posix(dir), SHA: 'chk2' });
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.ok(existsSync(path.join(f1.base, 'releases', 'chk2', '.next', 'static', 'chunks', 'old-abc.js')), 'old chunk must survive');
  assert.ok(existsSync(path.join(f1.base, 'releases', 'chk2', '.next', 'static', 'chunks', 'new-def.js')));
});

// ---- prune keeps current + previous by recorded switch order (ticket releases-pipeline/01) ----
const pruneFixture = () => {
  const base = mkdtempSync(path.join(tmpdir(), 'prune-fx-'));
  const sh = `cd "${posix(base)}" && mkdir -p releases/a releases/p releases/b releases/legacy releases/junk-old releases/failed-old releases/fresh shared/state \
    && ln -s releases/b current && printf 'a\\np\\nb\\n' > shared/state/release-order \
    && touch -d '3 days ago' releases/a releases/p releases/legacy releases/junk-old releases/failed-old`;
  assert.equal(bash(['-c', sh]).status, 0);
  return base;
};
const prune = (base: string, keep: string) => bash([script, 'prune', posix(base)], { SITE: 'mall', SHA: 'x', KEEP_RELEASES: keep });

test('prune: keeps current + previous (recorded order) and legacy; removes old listed, old junk and failed dirs; keeps a fresh unlisted dir', fx, () => {
  const base = pruneFixture();
  const r = prune(base, '2');
  assert.equal(r.status, 0, r.stderr);
  const has = (n: string) => existsSync(path.join(base, 'releases', n));
  assert.equal(has('b'), true, 'current kept');
  assert.equal(has('p'), true, 'previous release kept although older by mtime than the junk');
  assert.equal(has('legacy'), true, 'legacy is never pruned');
  assert.equal(has('a'), false, 'old listed release removed');
  assert.equal(has('junk-old'), false, 'old unlisted junk removed');
  assert.equal(has('failed-old'), false, 'old unlisted failed dir removed');
  assert.equal(has('fresh'), true, 'unlisted dir younger than a day may be a release in flight');
});

test('prune: KEEP=3 also keeps the third newest listed release', fx, () => {
  const base = pruneFixture();
  assert.equal(prune(base, '3').status, 0);
  assert.equal(existsSync(path.join(base, 'releases', 'a')), true);
  assert.equal(existsSync(path.join(base, 'releases', 'junk-old')), false);
});

test('prune: without a release-order file nothing listed is lost: current and legacy survive, only old unlisted dirs go', fx, () => {
  const base = pruneFixture();
  assert.equal(bash(['-c', `rm "${posix(base)}/shared/state/release-order"`]).status, 0);
  assert.equal(prune(base, '2').status, 0);
  const has = (n: string) => existsSync(path.join(base, 'releases', n));
  assert.equal(has('b') && has('legacy') && has('fresh'), true);
  assert.equal(has('junk-old') || has('failed-old'), false);
});

test('a successful switch records the sha in release-order (and the previous one first); a rolled-back release is never recorded', fx, () => {
  const f = fixture('ord1');
  assert.equal(f.run().status, 0);
  const order = () => readFileSync(path.join(f.base, 'shared', 'state', 'release-order'), 'utf8').trim().split('\n');
  assert.deepEqual(order(), ['ord1']);
  const f2 = fixture('ord2', f.base);
  assert.equal(f2.run().status, 0);
  assert.deepEqual(order(), ['ord1', 'ord2']);
  assert.equal(existsSync(path.join(f.base, 'releases', 'ord2', '.switched-at')), true);
  const f3 = fixture('ord3', f.base);
  assert.equal(f3.run({ FAKE_PM2_CWD: '/somewhere/old' }).status, 7);
  assert.deepEqual(order(), ['ord1', 'ord2']);
});
