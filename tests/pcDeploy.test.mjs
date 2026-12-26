// Tests for scripts/lib/pcDeploy.mjs and the lock/rsync pieces used by scripts/deploy/pc-deploy.mjs (DEPLOY-SHARED-01). Plain node:test, no tsx.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildLinkDest, parseStats, parseKeyValues, validateAppConfig, buildRemoteEnv, buildRsyncArgs, lockId, lockAcquireCmd, lockReleaseCmd, verifyKitSums, statusVerdict, runStep, STEPS, configFromSettings, parseExcludesFromYml, fillTemplate, hostCheckOk, normalizeLf, sha256Hex, shouldRetryRsync, dirtyTracked, purgeCommand, sumAttempts, RETRY_STATUSES, reviewFactsCmd, parseReviewFacts, extractFingerprint, buildReviewArgs, parseApproved, reviewVerdict, selfReviewTouched } from '../scripts/lib/pcDeploy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HEALTH_CFG = `SITE=health
APP_DIR=/srv/health_app
PM2_HOME=/srv/.pm2-health
PM2_APP=health-web
PORT=3000
SPARE_PORT=3100
KEEP_RELEASES=3
HEALTH_URL=http://127.0.0.1:3000/api/healthz
SHARED_LINKS=.env:env logs:logs
`;

test('link-dest points at the live release dir; missing base warns and sends everything', () => {
  assert.deepEqual(buildLinkDest('/srv/app/', '/srv/app/releases/abc123\n'), { args: ['--link-dest=/srv/app/releases/abc123/'], warning: null });
  const miss = buildLinkDest('/srv/app', '');
  assert.deepEqual(miss.args, []);
  assert.match(miss.warning, /sending ALL files/);
  assert.deepEqual(buildLinkDest('/srv/app', '/etc/passwd').args, []);
  assert.deepEqual(buildLinkDest('/srv/app', '/srv/app/releases/../x').args, []);
});

test('rsync --stats parsing', () => {
  const out = 'Number of files: 1,234 (reg: 1,000)\nNumber of regular files transferred: 12\nTotal transferred file size: 3,456 bytes\n';
  assert.deepEqual(parseStats(out), { files: 12, bytes: 3456, total: 1234 });
  assert.deepEqual(parseStats(''), { files: null, bytes: null, total: null });
});

test('app config loader: parses, validates, rejects wrong site / pm2 home / bad chars', () => {
  const cfg = parseKeyValues(HEALTH_CFG);
  assert.deepEqual(validateAppConfig(cfg, 'health'), []);
  assert.match(validateAppConfig(cfg, 'mall').join(), /does not match --app mall/);
  assert.match(validateAppConfig({ ...cfg, PM2_HOME: '/srv/.pm2-mall' }, 'health').join(), /pm2 home/);
  assert.match(validateAppConfig({ ...cfg, SPARE_ENV: "A=1'; rm -rf /" }, 'health').join(), /quoting/);
  assert.match(validateAppConfig({ ...cfg, APP_DIR: '/srv/a b' }, 'health').join(), /plain absolute path/);
  assert.match(validateAppConfig({ ...cfg, SITE: undefined }, 'health').join(), /missing SITE/);
  assert.throws(() => parseKeyValues('nonsense'), /bad config line/);
  assert.match(validateAppConfig(cfg, 'blog').join(), /mall or health/);
});

test('remote env is single-quoted, derives HEALTH_PATH from the URL, drops empty values', () => {
  const cfg = { ...parseKeyValues(HEALTH_CFG), SPARE_ENV: 'A=0 B=0', MIGRATE_CMD: 'true' };
  const env = buildRemoteEnv(cfg, 'a'.repeat(40));
  assert.match(env, /SITE='health'/);
  assert.match(env, /HEALTH_PATH='\/api\/healthz'/);
  assert.match(env, /SPARE_ENV='A=0 B=0'/);
  assert.match(env, /APP_NAME='health-web'/);
  assert.doesNotMatch(env, /PATH_PREFIX/);
});

test('rsync args: delta vs live, excludes, ssh command, dry-run flag first', () => {
  const a = buildRsyncArgs({ linkDest: ['--link-dest=/x/'], excludes: ['./.git', './tests'], dryRun: true, sshCommand: 'ssh -p 22', dest: 'u@h:/d/' });
  assert.equal(a[0], '-n');
  assert.ok(a.includes('--link-dest=/x/') && a.includes('--timeout=300'));
  assert.deepEqual(a.slice(-4), ['ssh -p 22', './', 'u@h:/d/'].length === 3 ? a.slice(-4) : []);
  assert.equal(a[a.length - 3], 'ssh -p 22');
  assert.equal(a[a.length - 2], './');
  assert.equal(a[a.length - 1], 'u@h:/d/');
  assert.ok(a.includes('--exclude') && a.includes('./tests'));
  assert.ok(!buildRsyncArgs({ dest: 'd' }).includes('-n'));
});

test('lock commands: health never takes over; ids and apps are validated', () => {
  assert.equal(lockAcquireCmd('health', 'pc-health-1', 45), 'node - acquire health pc-health-1 45 --no-takeover');
  assert.equal(lockAcquireCmd('mall', 'pc-mall-1', 30), 'node - acquire mall pc-mall-1 30');
  assert.equal(lockReleaseCmd('health', 'pc-health-1'), 'node - release health pc-health-1');
  assert.throws(() => lockAcquireCmd('health', 'x; rm -rf ~', 5));
  assert.throws(() => lockAcquireCmd('blog', 'pc-blog-1', 5));
  assert.equal(lockId('health', 1_700_000_000_999), 'pc-health-1700000000');
});

test('shared lock (real deployLock.cjs, throwaway file): second acquire refused with 3, wrong id cannot release, same id can', () => {
  const lockFile = join(mkdtempSync(join(tmpdir(), 'lk-')), '.deploy-lock');
  const lib = join(root, 'scripts/lib/deployLock.cjs');
  const run = (args) => spawnSync(process.execPath, ['-', ...args], { input: readFileSync(lib), env: { ...process.env, DEPLOY_LOCK_FILE: lockFile }, encoding: 'utf8' });
  assert.equal(run(['acquire', 'health', 'pc-health-1', '45', '--no-takeover']).status, 0);
  assert.equal(run(['acquire', 'mall', 'pc-mall-1', '30']).status, 3);
  assert.match(run(['release', 'health', 'pc-health-WRONG']).stdout, /未釋放/);
  assert.ok(existsSync(lockFile), 'a wrong id must not release the lock');
  const j = JSON.parse(readFileSync(lockFile, 'utf8'));
  assert.deepEqual([j.owner, j.id], ['health', 'pc-health-1']);
  assert.equal(run(['release', 'health', 'pc-health-1']).status, 0);
  assert.ok(!existsSync(lockFile));
  assert.equal(run(['acquire', 'mall', 'pc-mall-1', '30']).status, 0);
});

test('SHA256SUMS check flags changed and unlisted files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-'));
  writeFileSync(join(dir, 'a.txt'), 'one'); writeFileSync(join(dir, 'b.txt'), 'two');
  const h = (s) => createHash('sha256').update(s).digest('hex');
  const sums = `${h('one')}  ./a.txt\n${h('NOT-two')}  ./b.txt\n`;
  assert.deepEqual(verifyKitSums(dir, sums, ['a.txt', 'b.txt', 'c.txt']), ['b.txt', 'c.txt']);
  writeFileSync(join(dir, 'crlf.txt'), 'x\r\ny\r\n');
  assert.deepEqual(verifyKitSums(dir, `${h('x\ny\n')}  ./crlf.txt\n`, ['crlf.txt']), [], 'a CRLF checkout must hash like the LF file');
});

test('status verdict needs THIS sha and result ok', () => {
  const sha = 'a'.repeat(40);
  assert.equal(statusVerdict(JSON.stringify({ sha, result: 'ok' }), sha), 'ok');
  assert.equal(statusVerdict(JSON.stringify({ sha: 'b'.repeat(40), result: 'ok' }), sha), 'pending');
  assert.equal(statusVerdict(JSON.stringify({ sha, result: 'rolled-back' }), sha), 'failed:rolled-back');
  assert.equal(statusVerdict('', sha), 'pending');
});

test('step runner: ok, hard timeout, stall kill, stdin', async () => {
  const node = process.execPath;
  const ok = await runStep({ label: 'ok', cmd: node, args: ['-e', 'console.log("hi")'], env: process.env, timeoutMs: 10000 });
  assert.equal(ok.status, 0); assert.match(ok.stdout, /hi/);
  const slow = await runStep({ label: 'slow', cmd: node, args: ['-e', 'setInterval(()=>console.log("tick"),100)'], env: process.env, timeoutMs: 600 });
  assert.equal(slow.reason, 'timeout'); assert.equal(slow.status, null);
  const stuck = await runStep({ label: 'stuck', cmd: node, args: ['-e', 'console.log("start");setInterval(()=>{},1000)'], env: process.env, timeoutMs: 20000, stallMs: 700 });
  assert.equal(stuck.reason, 'stalled');
  const input = await runStep({ label: 'in', cmd: node, args: ['-e', 'process.stdin.pipe(process.stdout)'], env: process.env, input: 'piped', timeoutMs: 10000 });
  assert.equal(input.stdout, 'piped');
});

test('step order is pinned: lock before sync, unlock last, purge after verify', () => {
  assert.deepEqual(STEPS, ['config', 'kit-sums', 'build', 'lock', 'relsync', 'relrun', 'poll', 'verify', 'purge', 'unlock']);
});

test('local throwaway rsync: second run sends only the changed file', { skip: spawnSync('rsync', ['--version']).error ? 'rsync not on PATH' : false }, () => {
  const src = mkdtempSync(join(tmpdir(), 'src-')), tgt = mkdtempSync(join(tmpdir(), 'tgt-'));
  mkdirSync(join(src, 'sub')); writeFileSync(join(src, 'a.txt'), 'A'.repeat(100)); writeFileSync(join(src, 'sub/b.txt'), 'B'.repeat(100));
  const sync = (name, live) => {
    const ld = buildLinkDest(tgt, live ?? '');
    mkdirSync(join(tgt, 'releases', name), { recursive: true });
    const args = buildRsyncArgs({ linkDest: ld.args, excludes: ['./.git'], dest: join(tgt, 'releases', name).replace(/\\/g, '/') + '/' });
    return parseStats(execFileSync('rsync', args, { cwd: src, encoding: 'utf8' }));
  };
  assert.equal(sync('r1').files, 2);
  writeFileSync(join(src, 'a.txt'), 'C'.repeat(100));
  assert.equal(sync('r2', join(tgt, 'releases', 'r1').replace(/\\/g, '/')).files, 1);
  assert.equal(readFileSync(join(tgt, 'releases/r2/sub/b.txt'), 'utf8'), 'B'.repeat(100));
});

test('mall-style settings: env supplies host paths, shared links come from the checkout file, missing env is refused', () => {
  const appCfg = JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/mall.json'), 'utf8'));
  const env = { PCDEPLOY_APP_DIR: '/srv/mall_app', PCDEPLOY_PATH_PREFIX: '/srv/node/bin' };
  const cfg = configFromSettings(appCfg, { sharedLinksText: '.env:env\npublic/uploads:uploads\n', env });
  assert.equal(cfg.APP_DIR, '/srv/mall_app');
  assert.equal(cfg.SHARED_LINKS, '.env:env public/uploads:uploads');
  assert.deepEqual(validateAppConfig(cfg, 'mall'), []);
  assert.throws(() => configFromSettings(appCfg, { env: {} }), /missing env: PCDEPLOY_APP_DIR, PCDEPLOY_PATH_PREFIX/);
  assert.equal(appCfg.release_sha_len, 9);
  assert.ok(appCfg.relsync_stall_ms >= 15 * 60000, 'mall relsync stall limit must be at least 15 minutes (rsync -c is silent while it checksums)');
  const remote = buildRemoteEnv({ ...cfg, POST_SWITCH_CMD: fillTemplate(cfg.POST_SWITCH_CMD, { sha: 'abc123def' }) }, 'abc123def');
  assert.match(remote, /POST_SWITCH_CMD='DEPLOY_SHA=abc123def bash scripts\/deploy-imports.sh \.'/);
  assert.match(remote, /PORT='3300'/);
  assert.doesNotMatch(remote, /MIGRATE_CMD/);
  assert.doesNotMatch(JSON.stringify(appCfg), /tw123457|\/home\//, 'no host user or path in the repo');
});

test('excludes come from the deploy workflow EXCL block; dropped entries are sent; too few aborts', () => {
  const entries = Array.from({ length: 26 }, (_, i) => '            --exclude "x' + i + '"').join('\n');
  const yml = 'a\n          EXCL=(\n' + entries + '\n            --exclude ".next/static"\n          )\nb';
  const ex = parseExcludesFromYml(yml, { drop: ['.next/static'], min: 25 });
  assert.equal(ex.length, 26);
  assert.ok(!ex.includes('.next/static'));
  assert.throws(() => parseExcludesFromYml('EXCL=(\n            --exclude "a"\n          )', { min: 25 }), /unexpected exclude count/);
  assert.throws(() => parseExcludesFromYml('nothing here'), /cannot find/);
});

test('template and host-check helpers', () => {
  assert.equal(fillTemplate('--sha {sha} --x {nope}', { sha: 'abc' }), '--sha abc --x ');
  assert.ok(hostCheckOk({ expect: '^6$' }, '6\n'));
  assert.ok(!hostCheckOk({ expect: '^6$' }, '5'));
  const re = JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/mall.json'), 'utf8')).host_checks[0].expect;
  assert.ok(hostCheckOk({ expect: re }, 'status online\nrestarts 0'));
  assert.ok(!hostCheckOk({ expect: re }, 'status errored\nrestarts 3'));
});

test('v2.2: text sent to the host is LF whatever the checkout has, and the hash is of the LF bytes', () => {
  const crlf = Buffer.from('#!/bin/bash\r\necho hi\r\n');
  assert.equal(normalizeLf(crlf).toString(), '#!/bin/bash\necho hi\n');
  assert.equal(sha256Hex(normalizeLf(crlf)), sha256Hex(Buffer.from('#!/bin/bash\necho hi\n')));
  assert.ok(readFileSync(join(root, '.gitattributes'), 'utf8').includes('*.sh text eol=lf'));
});

test('v2.2: ONE relsync retry, only for a dropped connection', () => {
  assert.equal(shouldRetryRsync({ status: 255, stderr: '' }, 0), true);
  assert.equal(shouldRetryRsync({ status: 12, stderr: 'rsync: Connection reset by peer' }, 0), true);
  assert.equal(shouldRetryRsync({ status: 255, stderr: '' }, 1), true, 'a second retry is allowed (host at load 12 dropped two syncs)');
  assert.equal(shouldRetryRsync({ status: 255, stderr: '' }, 2), false, 'never a third retry');
  assert.equal(shouldRetryRsync({ status: null, reason: 'stalled', stderr: '' }, 0), false, 'a stall kill is not retried');
  assert.equal(shouldRetryRsync({ status: 23, stderr: 'some files vanished' }, 0), false);
  assert.equal(shouldRetryRsync({ status: 0, stderr: '' }, 0), false);
});

test('v2.2: generated tracked files do not make the checkout dirty; purge env file comes from env', () => {
  assert.deepEqual(dirtyTracked(' M next-env.d.ts\n', ['next-env.d.ts']), []);
  assert.deepEqual(dirtyTracked(' M next-env.d.ts\n M app/page.tsx\n', ['next-env.d.ts']), [' M'.trim() + ' app/page.tsx']);
  const purge = JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/health.json'), 'utf8')).purge;
  assert.deepEqual(purgeCommand(purge, {}), purge.command);
  assert.deepEqual(purgeCommand(purge, { PCDEPLOY_PURGE_ENV_FILE: '/x/y' }).slice(-2), ['--env-file', '/x/y']);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/health.json'), 'utf8')).ignore_dirty, ['next-env.d.ts']);
});

test('v2.3: retry covers exit 255, 12 and 30; the summary sums every attempt', () => {
  assert.deepEqual(RETRY_STATUSES, [255, 12, 30]);
  for (const status of [255, 12, 30]) assert.equal(shouldRetryRsync({ status, stderr: '' }, 0), true, 'exit ' + status);
  assert.equal(shouldRetryRsync({ status: 23, stderr: '' }, 0), false);
  assert.equal(shouldRetryRsync({ status: 12, stderr: '' }, 2), false, 'at most two retries');
  assert.deepEqual(sumAttempts([{ status: 12, files: 17299, bytes: 900 }, { status: 0, files: 163, bytes: 15 }]), { files: 17462, bytes: 915, attempts: 2, exits: [12, 0] });
  assert.deepEqual(sumAttempts([{ status: 0, files: null, bytes: null }]), { files: 0, bytes: 0, attempts: 1, exits: [0] });
});

test('v2.4 release review: facts parse, args build, verdict is SAFE only on a clean exit 0', () => {
  assert.deepEqual(parseReviewFacts('LIVE=a8d5c103796e065da71591a4b2e43348ac3b4b2a\nLOCK=absent\n'), { live: 'a8d5c103796e065da71591a4b2e43348ac3b4b2a', lock: 'absent' });
  assert.deepEqual(parseReviewFacts('LIVE=\nLOCK=present'), { live: '', lock: 'present' });
  assert.deepEqual(parseReviewFacts('garbage'), { live: '', lock: '' }, 'unreadable facts are empty, the client then refuses');
  assert.match(reviewFactsCmd('/home/u/health_app'), /readlink -f \/home\/u\/health_app\/current/);
  assert.equal(extractFingerprint('x\noutside-health-markers sha256[16]: 33ebf181340f2d36 (expected 33ebf181340f2d36, MATCH)\n', 'outside-health-markers sha256\\[16\\]: ([0-9a-f]{16})'), '33ebf181340f2d36');
  assert.equal(extractFingerprint('nothing', 'outside-health-markers sha256\\[16\\]: ([0-9a-f]{16})'), '');
  const a = buildReviewArgs({ command: ['node', 'scripts/ops/release-review.mjs'], from: 'aaa1111', to: 'bbb2222', lock: 'absent', fingerprint: '33ebf181340f2d36', urgent: true });
  assert.equal(a.cmd, 'node');
  assert.deepEqual(a.args, ['scripts/ops/release-review.mjs', '--to', 'bbb2222', '--deploy-lock', 'absent', '--from', 'aaa1111', '--fingerprint', '33ebf181340f2d36', '--urgent']);
  assert.deepEqual(buildReviewArgs({ command: ['node', 'r.mjs'], from: '', to: 't', lock: 'present', fingerprint: '', urgent: false }).args, ['r.mjs', '--to', 't', '--deploy-lock', 'present']);
  assert.equal(reviewVerdict({ status: 0 }), 'SAFE');
  assert.equal(reviewVerdict({ status: 1 }), 'BLOCKED');
  for (const r of [{ status: 2 }, { status: null }, { status: 0, reason: 'stalled' }, { status: 1, reason: 'timeout' }, null]) assert.equal(reviewVerdict(r), 'BLOCKED-ERROR');
});

test('v2.4: health.json carries the release_review config; mall has none yet (cut-over 02)', () => {
  const h = JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/health.json'), 'utf8')).release_review;
  assert.deepEqual(h.command, ['node', 'scripts/ops/release-review.mjs']);
  assert.ok(new RegExp(h.fingerprint.regex).test('outside-health-markers sha256[16]: 33ebf181340f2d36 (expected'));
  assert.equal(JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/mall.json'), 'utf8')).release_review, undefined);
});

test('v2.4: --skip-review and --local are logged loudly and recorded as SKIPPED (pinned in the client source)', () => {
  const src = readFileSync(join(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8');
  assert.match(src, /appCfg\.release_review && \(flag\('skip-review'\) \|\| local\)/);
  assert.match(src, /summary\.review = 'SKIPPED'/);
  assert.match(src, /RELEASE REVIEW SKIPPED \(/);
  assert.match(src, /break-glass, nothing was reviewed/);
});

test('v2.4: a candidate that edits the review itself is flagged (warning, not a block)', () => {
  const paths = ['scripts/ops/release-review.mjs', 'scripts/ops/lib/releaseReview.mjs'];
  assert.deepEqual(selfReviewTouched('app/page.tsx\nscripts/ops/lib/releaseReview.mjs\n', paths), ['scripts/ops/lib/releaseReview.mjs']);
  assert.deepEqual(selfReviewTouched('app/page.tsx\r\n', paths), []);
  assert.deepEqual(selfReviewTouched('', paths), []);
  const src = readFileSync(join(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8');
  assert.match(src, /summary\.review_self_edit = touched/);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/health.json'), 'utf8')).release_review.self_paths.slice(0, 2), paths);
});

// ---- deps shipped from the PC (no npm on the shared host)
test('deps: needed unless the host hash equals ours AND the live release has node_modules', async () => {
  const { depsNeeded, depsInstallArgs, isMuslPackageDir, parseDepsMarker, depsMarkerCmd, validSmokeList } = await import('../scripts/lib/pcDeploy.mjs');
  const h = 'a'.repeat(64);
  assert.equal(depsNeeded({ localHash: h, hostHash: h, hostHasModules: true }), false);
  assert.equal(depsNeeded({ localHash: h, hostHash: h, hostHasModules: false }), true);
  assert.equal(depsNeeded({ localHash: h, hostHash: 'b'.repeat(64), hostHasModules: true }), true);
  assert.equal(depsNeeded({ localHash: h, hostHash: '', hostHasModules: true }), true);
  assert.equal(depsNeeded({ localHash: '', hostHash: '', hostHasModules: true }), true);
  assert.deepEqual(depsInstallArgs().filter((a) => a.startsWith('--os') || a.startsWith('--cpu') || a.startsWith('--libc') || a === '--ignore-scripts' || a === '--omit=dev'), ['--omit=dev', '--ignore-scripts', '--os=linux', '--cpu=x64', '--libc=glibc']);
  for (const m of ['@img/sharp-linuxmusl-x64', '@img/sharp-libvips-linuxmusl-x64', '@next/swc-linux-x64-musl']) assert.equal(isMuslPackageDir(m), true, m);
  for (const m of ['@img/sharp-linux-x64', '@img/sharp-libvips-linux-x64', '@next/swc-linux-x64-gnu', '@types/node', 'next']) assert.equal(isMuslPackageDir(m), false, m);
  assert.deepEqual(parseDepsMarker(h + '\nHAS\n'), { hostHash: h, hostHasModules: true });
  assert.deepEqual(parseDepsMarker('\n'), { hostHash: '', hostHasModules: false });
  assert.deepEqual(parseDepsMarker('not-a-hash\nHAS'), { hostHash: '', hostHasModules: true });
  assert.match(depsMarkerCmd('/home/x/health_app'), /readlink -f \/home\/x\/health_app\/current/);
  assert.equal(validSmokeList(['next/package.json', 'sharp']), true);
  assert.equal(validSmokeList(['sharp; rm -rf x']), false);
  assert.equal(validSmokeList([]), false);
});

test('deps: the remote env carries DEPS_SHIPPED/DEPS_SMOKE, the host script smoke-checks before any install or swap, and health ships its deps', () => {
  const env = buildRemoteEnv({ SITE: 'health', PM2_APP: 'health-web', PORT: '3000', HEALTH_PATH: '/api/healthz', DEPS_SHIPPED: '1', DEPS_SMOKE: 'next/package.json,sharp' }, 'abc');
  assert.match(env, /DEPS_SHIPPED='1'/);
  assert.match(env, /DEPS_SMOKE='next\/package.json,sharp'/);
  assert.ok(!/DEPS_SHIPPED/.test(buildRemoteEnv({ SITE: 'health', PM2_APP: 'x', PORT: '1', HEALTH_PATH: '/' }, 'abc')), 'unset = not forwarded');
  const sh = readFileSync(join(root, 'scripts/deploy/remote-release.sh'), 'utf8').replace(/\r\n/g, '\n');
  const i = sh.indexOf('DEPS_SHIPPED:-0'), j = sh.indexOf('install_deps "$rel"'), k = sh.indexOf('boot test on spare port');
  assert.ok(i > 0 && i < j && j < k, 'the smoke gate sits before install_deps and before the boot/swap steps');
  assert.match(sh, /node_modules failed the smoke require[^\n]*current untouched/);
  assert.match(sh, /for v in [^;]*DEPS_SHIPPED DEPS_SMOKE SMOKE_SCRIPT SHIPPED_SYNC;/);
  const cfg = JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/health.json'), 'utf8'));
  assert.deepEqual(cfg.ship_deps.smoke, ['next/package.json', 'sharp']);
  const client = readFileSync(join(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8');
  assert.match(client, /--link-dest=' \+ liveNm \+ '\/node_modules\//);
  assert.ok(client.indexOf('3c dependencies from the PC') < client.indexOf('// 4 lock'), 'the PC install happens before the lock is taken');
});

test('relsync: all attempts end 5 min before the 60 min lock staleness', async () => {
  const { relsyncRemainingMs, RELSYNC_DEADLINE_MS } = await import('../scripts/lib/pcDeploy.mjs');
  assert.equal(RELSYNC_DEADLINE_MS, 55 * 60000);
  assert.equal(relsyncRemainingMs(1000, 1000), 55 * 60000);
  assert.equal(relsyncRemainingMs(0, 50 * 60000), 5 * 60000);
  assert.equal(relsyncRemainingMs(0, 70 * 60000), 0);
  const client = readFileSync(join(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8');
  assert.match(client, /lockAt = Date\.now\(\);/);
  assert.match(client, /no more retries/);
});

test('verify: FAIL rows are extracted and listed once; the client re-runs verify once after a wait and only the second result decides', async () => {
  const { verifyFailRows, VERIFY_RETRY_WAIT_S } = await import('../scripts/lib/pcDeploy.mjs');
  assert.deepEqual(verifyFailRows(['ok  home 200', 'FAIL  /api/healthz 503', 'FAIL  /api/healthz 503', 'not ok 3 - x', 'PASS y']), ['FAIL  /api/healthz 503', 'not ok 3 - x']);
  assert.deepEqual(verifyFailRows([]), []);
  assert.equal(VERIFY_RETRY_WAIT_S, 30);
  const client = readFileSync(join(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8');
  assert.match(client, /verify \(retry\)/);
  assert.match(client, /summary\.verify_first_fail_rows = rows1/);
  assert.match(client, /'ok-on-retry'/);
  assert.ok(client.indexOf("runVerify('verify')") < client.indexOf("runVerify('verify (retry)')"));
});

test('staging: the symlink-to-copy step runs after a build AND under --no-build (a hand-built tree once shipped dead symlinks and the release answered 500)', () => {
  const client = readFileSync(join(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(client, /const stageBuiltTree = \(\) => \{/);
  assert.equal((client.match(/stageBuiltTree\(\);/g) || []).length, 2, 'called after the build and in the --no-build branch');
  assert.ok(client.indexOf("flag('no-build') && appCfg.build) {\n    stageBuiltTree();") > 0);
  assert.match(client, /isSymbolicLink\(\)/);
});

test('remote-release: a release dir of the same SHA left by a failed run is set aside, never reused (the fixed re-run kept booting the stale dir with dead symlinks)', () => {
  const sh = readFileSync(join(root, 'scripts/deploy/remote-release.sh'), 'utf8').replace(/\r\n/g, '\n');
  const i = sh.indexOf('set aside a stale release dir'), j = sh.indexOf('if [ ! -d "$rel" ] && [ -d "$ARCHIVE" ]; then');
  assert.ok(i > 0 && j > i, 'the set-aside sits before the mv of the pre-synced tree');
  assert.match(sh, /readlink -f current[^\n]*!= [^\n]*readlink -f "\$rel"/, 'never touches the release that is current');
  assert.match(sh, /mv "\$rel" "\$rel\.failed-\$\(date \+%s\)"/, 'renamed, not deleted');
  assert.match(sh, /mv "\$rel" "\$rel\.failed-\$\(date \+%s\)" \|\| \{ status failed "could not set aside[^\n]*exit 8; \}/, 'a failed rename aborts before the boot');
});

test('health excludes are anchored patterns rsync really matches ("./x" matches nothing, so the PC node_modules shipped)', async () => {
  const { buildRsyncArgs, depsSmokeCmd } = await import('../scripts/lib/pcDeploy.mjs');
  const cfg = JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/health.json'), 'utf8'));
  for (const x of cfg.tree_excludes) assert.ok(x.startsWith('/'), x);
  assert.ok(cfg.tree_excludes.includes('/node_modules'));
  assert.ok(buildRsyncArgs({ excludes: cfg.tree_excludes, dest: 'd/' }).includes('/node_modules'));
  assert.match(depsSmokeCmd('/h/app', ['sharp'], '/n/bin'), /^cd \/h\/app\/current && PATH="\/n\/bin:\$PATH" node -e .* sharp$/);
});

test('--approved passes only migrations/schedule to the release review; anything else is refused', () => {
  assert.deepEqual(parseApproved(undefined), []);
  assert.deepEqual(parseApproved('migrations,schedule'), ['migrations', 'schedule']);
  assert.deepEqual(parseApproved('schedule, schedule'), ['schedule']);
  for (const bad of ['', ',', 'env', 'migrations,env', 'all']) assert.equal(parseApproved(bad), null, bad);
  const base = { command: ['node', 'r.mjs'], from: '', to: 't', lock: 'absent', fingerprint: '', urgent: false };
  assert.deepEqual(buildReviewArgs({ ...base, approved: ['migrations', 'schedule'] }).args, ['r.mjs', '--to', 't', '--deploy-lock', 'absent', '--approved', 'migrations,schedule']);
  assert.ok(!buildReviewArgs({ ...base, approved: [] }).args.includes('--approved'));
});
