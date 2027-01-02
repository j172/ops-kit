#!/usr/bin/env node
// PC-side deploy client for mall and health (DEPLOY-SHARED-01; Q2025/Q2026/Q2176/Q2177).
//   node pc-deploy.mjs --app health --tree <checkout> [--sha <full sha>] [--dry] [--no-build] [--build-only] [--local <dir>]
// Steps: config, kit-sums, build (local), lock (~/.deploy-lock), relsync (rsync --link-dest = live release), relrun (remote-release.sh), poll, verify, purge, unlock.
// --dry: build/lock are skipped and rsync runs with -n (nothing changes on the host). --local <dir>: throwaway target dir instead of the host (rsync + lock only).
// Settings come from the environment (SSH_HOST, SSH_PORT, SSH_USER, SSH_KEY_PATH, optional SSH_KEY_PASSPHRASE, RSYNC_BIN, SSH_BIN, HEALTH_PUBLIC_URL) and from the checkout's release-config; nothing host-specific lives here. Secret values are never printed.
import { readFileSync, writeFileSync, mkdtempSync, appendFileSync, existsSync, readdirSync, lstatSync, readlinkSync, rmSync, cpSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLinkDest, parseStats, parseKeyValues, validateAppConfig, buildRemoteEnv, buildRsyncArgs, lockId, lockAcquireCmd, lockReleaseCmd, verifyKitSums, statusVerdict, runStep, configFromSettings, parseExcludesFromYml, fillTemplate, hostCheckOk, normalizeLf, sha256Hex, sumAttempts, reviewFactsCmd, parseReviewFacts, extractFingerprint, buildReviewArgs, parseApproved, reviewVerdict, selfReviewTouched, shouldRetryRsync, dirtyTracked, purgeCommand } from '../lib/pcDeploy.mjs';
import { BuildBusy, withBuildLock } from '../lib/buildLock.mjs';

import { depsInstallArgs, depsNeeded, isMuslPackageDir, parseDepsMarker, depsMarkerCmd, depsSmokeCmd, validSmokeList } from '../lib/pcDeploy.mjs';

import { verifyFailRows, VERIFY_RETRY_WAIT_S } from '../lib/pcDeploy.mjs';
import { readMarkerCmd, parseMarker, guardVerdict, BLOB_HISTORY } from '../lib/catalogSyncOps.mjs';

import { MAX_RSYNC_RETRIES, relsyncRemainingMs } from '../lib/pcDeploy.mjs';
import { runOutputCheck } from '../lib/pcDeploy.mjs';
import { checkReleaseCap, recordRelease, releaseLogFile, urgentReason } from '../lib/releaseCap.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const kitRoot = resolve(here, '../..');
const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (n) => argv.includes('--' + n);
const app = opt('app'), tree = resolve(opt('tree') || '.'), dry = flag('dry'), local = opt('local');
const approved = parseApproved(opt('approved'));
const e = process.env;
const logFile = releaseLogFile(e);
try { mkdirSync(dirname(logFile), { recursive: true }); } catch { /* the release cap check reports a log it cannot read */ }
const urgentWhy = urgentReason(argv);
const log = (m) => { const l = new Date().toISOString() + ' [' + (app || '?') + '] ' + m; console.log(l); try { appendFileSync(logFile, l + '\n'); } catch { /* log is best effort */ } };
class Abort extends Error { constructor(code, m) { super(m); this.code = code; } }
const fail = (code, m) => { throw new Abort(code, m); };
const summary = { app, sha: null, files: null, bytes: null, ms: 0, lock: null, verify: null, purge: null };
const T0 = Date.now();

async function main() {
if (!app) fail(64, 'usage: --app mall|health --tree <dir>');
if (approved === null || (flag('approved') && !opt('approved'))) fail(64, '--approved takes a comma list of: migrations, schedule');
const appCfgPath = join(here, 'apps', app + '.json');
if (!existsSync(appCfgPath)) fail(64, 'no app settings for ' + app + ' (scripts/deploy/apps/' + app + '.json)');
const appCfg = JSON.parse(readFileSync(appCfgPath, 'utf8'));
if (urgentWhy === null) fail(64, '--urgent-reason needs a reason (>= 5 chars)');

// 1 config
let cfg;
try {
  cfg = appCfg.config_file
    ? parseKeyValues(readFileSync(join(tree, appCfg.config_file), 'utf8'))
    : configFromSettings(appCfg, { sharedLinksText: appCfg.shared_links_file ? readFileSync(join(tree, appCfg.shared_links_file), 'utf8') : '', env: e });
} catch (err) { fail(2, 'config: ' + err.message); }
const excludes = appCfg.excludes_from_yml ? parseExcludesFromYml(readFileSync(join(tree, appCfg.excludes_from_yml.file), 'utf8'), appCfg.excludes_from_yml) : appCfg.tree_excludes;
if (appCfg.dist_dir) cfg.DIST_DIR = appCfg.dist_dir; // the build folder, when it is not .next
const errs = validateAppConfig(cfg, app);
if (errs.length) fail(2, 'config: ' + errs.join('; '));
const sha = opt('sha') || execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
summary.sha = sha;
const rsha = sha.slice(0, appCfg.release_sha_len || 40); // the sha form the host release dir, status.json and the version marker use (health: full, mall: 9)
if (!/^[0-9a-f]{40}$/.test(sha)) fail(2, 'sha must be a full 40-char sha');
if (execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== sha) fail(2, 'checkout HEAD is not ' + sha.slice(0, 9));
if (!dry) { const dirty = dirtyTracked(execFileSync('git', ['-C', tree, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }), appCfg.ignore_dirty || []); if (dirty.length) fail(2, 'checkout has tracked changes: ' + dirty.slice(0, 5).join(', ')); }
log('config ok app=' + app + ' sha=' + sha.slice(0, 9) + (dry ? ' DRY' : '') + (local ? ' LOCAL-THROWAWAY' : ''));

// 2 kit sums
const kitFiles = ['scripts/deploy/pc-deploy.mjs', 'scripts/lib/pcDeploy.mjs', 'scripts/lib/buildLock.mjs', 'scripts/lib/releaseCap.mjs', 'scripts/lib/deployLock.cjs', 'scripts/deploy/remote-release.sh', 'scripts/deploy/apps/' + app + '.json', ...(appCfg.catalog_sync_guard ? ['scripts/lib/catalogSyncOps.mjs'] : [])];
const badSums = verifyKitSums(kitRoot, readFileSync(join(kitRoot, 'SHA256SUMS'), 'utf8'), kitFiles);
if (badSums.length && !flag('allow-unpinned')) fail(2, 'ops-kit files differ from SHA256SUMS: ' + badSums.join(', ') + ' (run from the pinned checkout)');
log('kit-sums ' + (badSums.length ? 'SKIPPED (allow-unpinned): ' + badSums.join(',') : 'ok'));
if (badSums.length) { // loud on purpose (HSA review of #18): an unpinned kit is not the reviewed kit
  const banner = '!!!!!! UNPINNED OPS-KIT: ' + badSums.join(', ') + ' differ from SHA256SUMS; this deploy runs UNREVIEWED kit code (--allow-unpinned) !!!!!!';
  log(banner); console.error(banner); summary.unpinned = badSums;
}

// one build on the workstation at a time (docs/SHARED-BUILD.md): the client's own builds take the same lock as shared-build.mjs
const buildLocked = async (limitMinutes, fn) => {
  try {
    return await withBuildLock({ holder: 'pc-deploy ' + app, repo: app, sha, limitMinutes }, fn, { env: e, waitMs: Number(opt('build-wait') || 30) * 60000, log });
  } catch (err) {
    if (err instanceof BuildBusy) fail(3, err.message + '; wait and rerun');
    throw err;
  }
};

// transport
const RSYNC = e.RSYNC_BIN || 'rsync', SSH = e.SSH_BIN || 'ssh';
const cyg = (p) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d) => '/cygdrive/' + d.toLowerCase()).replace(/\\/g, '/') : p);
const tmp = mkdtempSync(join(tmpdir(), 'pcdeploy-'));
let sshOpts = [], senv = { ...e }, user, host, sshCommand;
if (!local && !flag('build-only')) {
  const P = app.toUpperCase() + '_SSH_'; host = e[P + 'HOST'] || e.SSH_HOST; user = e[P + 'USER'] || e.SSH_USER; const keyRaw = e[P + 'KEY'] || e.SSH_KEY_PATH, keyPath = keyRaw && !/^([A-Za-z]:|[\/])/.test(keyRaw) && e.PCDEPLOY_KEY_ROOT ? join(e.PCDEPLOY_KEY_ROOT, keyRaw) : keyRaw, port = e[P + 'PORT'] || e.SSH_PORT || '22';
  if (![host, user, keyPath].every(Boolean)) fail(2, 'missing SSH_HOST / SSH_USER / SSH_KEY_PATH in the environment');
  sshOpts = ['-i', cyg(keyPath), '-p', port, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=10'];
  if (e.SSH_KEY_PASSPHRASE) { const ap = join(tmp, 'ap.cmd'); writeFileSync(ap, '@echo %SSH_PP%\r\n'); Object.assign(senv, { SSH_ASKPASS: cyg(ap), SSH_ASKPASS_REQUIRE: 'force', SSH_PP: e.SSH_KEY_PASSPHRASE, DISPLAY: 'x' }); }
  sshCommand = SSH + ' ' + sshOpts.join(' ');
}
const sshRun = (label, cmd, input, timeoutMs = 120000) =>
  local ? runStep({ label, cmd: 'bash', args: ['-c', cmd], cwd: local, env: { ...senv, HOME: local, DEPLOY_LOCK_FILE: join(local, '.deploy-lock') }, input, timeoutMs, stallMs: 0, log })
        : runStep({ label, cmd: SSH, args: [...sshOpts, user + '@' + host, cmd], env: senv, input, timeoutMs, stallMs: 0, log });

let lockHeld = null;
const unlock = async () => { if (!lockHeld) return; const r = await sshRun('unlock', lockReleaseCmd(app, lockHeld), readFileSync(join(kitRoot, 'scripts/lib/deployLock.cjs'))); lockHeld = null; return r; };
process.on('SIGINT', async () => { await unlock(); process.exit(130); });

try {
  // 3 build (local; the same steps the GitHub release job ran)
  const buildEnv = { ...e, NEXT_PUBLIC_BUILD_SHA: sha };
  for (const kv of (appCfg.build?.env_placeholders || [])) { const [k, ...v] = kv.split('='); if (!buildEnv[k]) buildEnv[k] = v.join('='); }
  // stage like the old tarball: no symlinks in .next3/node_modules (Turbopack links them to PC-absolute paths that do not exist on the host), public/data copied.
  // Also for --no-build: a hand-built tree skipped this once and the release answered 500 on the spare port (2026-12-20, node-cron-<hash> not found).
  const stageBuiltTree = () => {
    const nm = join(tree, '.next3/node_modules');
    if (existsSync(nm)) for (const n of readdirSync(nm)) { const p = join(nm, n); if (lstatSync(p).isSymbolicLink()) { const t = resolve(dirname(p), readlinkSync(p)); rmSync(p); cpSync(t, p, { recursive: true }); } }
    if (appCfg.build.stage_public_data && existsSync(join(tree, 'data'))) { mkdirSync(join(tree, 'public/data'), { recursive: true }); cpSync(join(tree, 'data'), join(tree, 'public/data'), { recursive: true }); }
  };
  if (!dry && !flag('no-build') && appCfg.build) {
    await buildLocked(40 * appCfg.build.commands.length, async (onStart) => {
      for (const c of appCfg.build.commands) { const r = await runStep({ label: 'build ' + c.join(' '), cmd: c[0], shell: c[0] === 'npm' && process.platform === 'win32', args: c.slice(1), cwd: tree, env: buildEnv, timeoutMs: 40 * 60000, stallMs: 15 * 60000, log, onStart }); if (r.status !== 0) fail(5, 'build step failed: ' + c.join(' ') + ' ' + r.stderr.slice(-300)); }
    });
    stageBuiltTree();
    const missing = appCfg.build.must_exist.filter((f) => !existsSync(join(tree, f)));
    if (missing.length) fail(5, 'build output missing: ' + missing.join(', '));
    log('build ok');
  } else if (!dry && flag('no-build') && appCfg.build) {
    stageBuiltTree();
    log('build skipped (--no-build); the tree was staged anyway (symlinks in .next3/node_modules replaced, public/data copied)');
  } else if (!appCfg.build && appCfg.prebuilt) {
    const missing = appCfg.prebuilt.must_exist.filter((f) => !existsSync(join(tree, f)));
    if (missing.length && dry) log('WARNING dry run: prebuilt tree is missing ' + missing.join(', ') + ' (a real run refuses)');
    else if (missing.length) fail(5, 'prebuilt tree is missing: ' + missing.join(', ') + ' (build it first; this app has no build step in the client)');
    log('prebuilt tree ok (no build step for this app)');
  } else log('build skipped');

  // 3a the checkout's build-output check, before any host read or write
  const oc = await runOutputCheck({ tree, dry, log });
  summary.output_check = oc.result;
  if (oc.result === 'failed') fail(5, 'build-output check refused the tree: ' + oc.detail);
  if (oc.result === 'warning') log('WARNING dry run: the build-output check fails on this tree (a real run refuses): ' + oc.detail);

  if (flag('build-only')) { summary.ms = Date.now() - T0; log('build-only: stopping before the lock; summary ' + JSON.stringify(summary)); return; }

  // 3b release review (DEPLOY-SHARED-05, Q2178): the checkout's own release-review runs BEFORE any host write; BLOCKED or a review that cannot run stops here.
  if (appCfg.release_review && (flag('skip-review') || local)) {
    summary.review = 'SKIPPED';
    log('RELEASE REVIEW SKIPPED (' + (local ? '--local' : '--skip-review') + '): break-glass, nothing was reviewed');
  } else if (appCfg.release_review) {
    const rv = appCfg.release_review;
    const facts = parseReviewFacts((await sshRun('review facts', reviewFactsCmd(cfg.APP_DIR))).stdout);
    if (!facts.lock) fail(7, 'release review: could not read the host facts (deploy-lock / live release)');
    let fingerprint = '';
    if (rv.fingerprint) {
      const fp = await runStep({ label: 'review fingerprint', cmd: rv.fingerprint.command[0], args: rv.fingerprint.command.slice(1), cwd: tree, env: senv, timeoutMs: 120000, stallMs: 0, log });
      fingerprint = fp.status === 0 ? extractFingerprint(fp.stdout, rv.fingerprint.regex) : '';
    }
    if (facts.live && rv.self_paths) {
      const df = await runStep({ label: 'review self-check', cmd: 'git', args: ['-C', tree, 'diff', '--name-only', facts.live + '..' + sha], env: senv, timeoutMs: 60000, stallMs: 0, log });
      const touched = df.status === 0 ? selfReviewTouched(df.stdout, rv.self_paths) : [];
      if (touched.length) { summary.review_self_edit = touched; log('WARNING release review: this candidate changes the review itself (' + touched.join(', ') + '), so it reviews itself; read the diff of those files by hand'); }
    }
    const ra = buildReviewArgs({ command: rv.command, from: facts.live, to: sha, lock: facts.lock, fingerprint, urgent: flag('urgent'), approved });
    if (approved.length) { summary.approved = approved; log('release review: approved on the command line: ' + approved.join(',')); }
    const rr0 = await runStep({ label: 'release review', cmd: ra.cmd, args: ra.args, cwd: tree, env: senv, timeoutMs: (rv.timeout_ms || 300000), stallMs: 0, log });
    const verdict = reviewVerdict(rr0);
    summary.review = verdict;
    log('release review verdict ' + verdict + ' (from ' + (facts.live || 'default').slice(0, 9) + ' to ' + sha.slice(0, 9) + ', lock ' + facts.lock + ', fingerprint ' + (fingerprint ? 'read' : 'NOT read') + (flag('urgent') ? ', --urgent' : '') + ')');
    if (verdict !== 'SAFE') {
      for (const l of String(rr0.stdout || '').split('\n').slice(-40)) log('  review| ' + l);
      if (verdict === 'BLOCKED-ERROR') log('  review| the review could not run: ' + String(rr0.stderr || rr0.reason || '').slice(-300));
      fail(7, 'release review ' + verdict + ': nothing was written to the host');
    }
  }

  // 3c dependencies from the PC (health: no npm on the shared host). Decided and prepared BEFORE the lock so the lock is held only for the sync.
  let depsStage = null, depsHash = null;
  if (appCfg.ship_deps && !local) {
    if (!validSmokeList(appCfg.ship_deps.smoke)) fail(2, 'ship_deps.smoke must be a non-empty list of module names');
    depsHash = sha256Hex(readFileSync(join(tree, 'package-lock.json')));
    const mk = await sshRun('deps marker', depsMarkerCmd(cfg.APP_DIR));
    const hm = parseDepsMarker(mk.stdout);
    if (mk.status !== 0) fail(6, 'deps marker read failed: ' + mk.stderr.slice(-200));
    let needed = depsNeeded({ localHash: depsHash, hostHash: hm.hostHash, hostHasModules: hm.hostHasModules });
    if (!needed) {
      // same lockfile is not enough: the live modules must also load on the host (a release once carried the PC's Windows binaries)
      const sm = await sshRun('deps smoke (live)', depsSmokeCmd(cfg.APP_DIR, appCfg.ship_deps.smoke, cfg.PATH_PREFIX));
      if (sm.status !== 0) { needed = true; log('deps: the live node_modules does not load on the host, shipping a fresh Linux set'); }
    }
    if (!needed) {
      summary.deps = 'reused'; log('deps: lockfile hash unchanged on the host, the live node_modules is reused (no npm anywhere)');
    } else if (dry) {
      summary.deps = 'would-ship'; log('deps: lockfile changed (or host has no node_modules): a real run would build Linux node_modules on the PC and ship them');
    } else {
      depsStage = tree + '-deps';
      mkdirSync(depsStage, { recursive: true });
      const marker = join(depsStage, '.lockhash');
      const cached = existsSync(marker) && readFileSync(marker, 'utf8').trim() === depsHash && existsSync(join(depsStage, 'node_modules'));
      if (cached) log('deps: PC stage already holds this lockfile (' + depsHash.slice(0, 12) + '), no install');
      else {
        rmSync(join(depsStage, 'node_modules'), { recursive: true, force: true }); rmSync(marker, { force: true });
        cpSync(join(tree, 'package.json'), join(depsStage, 'package.json')); cpSync(join(tree, 'package-lock.json'), join(depsStage, 'package-lock.json'));
        const ni = await buildLocked(40, (onStart) => runStep({ label: 'deps npm ci (linux x64 glibc, PC)', cmd: 'npm', shell: process.platform === 'win32', args: depsInstallArgs(), cwd: depsStage, env: e, timeoutMs: 40 * 60000, stallMs: 10 * 60000, log, onStart }));
        if (ni.status !== 0) fail(8, 'deps install on the PC failed: ' + (ni.stderr || ni.stdout).slice(-300).replace(/\n/g, ' | '));
        for (const scope of ['@img', '@next']) {
          const dir = join(depsStage, 'node_modules', scope);
          if (existsSync(dir)) for (const n of readdirSync(dir)) if (isMuslPackageDir(scope + '/' + n)) rmSync(join(dir, n), { recursive: true, force: true });
        }
        writeFileSync(marker, depsHash + '\n');
      }
      summary.deps = 'shipped'; summary.deps_hash = depsHash.slice(0, 12);
    }
  }

  // 3b catalog-sync drift guard (CATALOG-SYNC-REPO-PR-01): a sync changes the DB only; refuse to deploy while its data PR is not in this tree
  if (appCfg.catalog_sync_guard && !dry) {
    const gf = appCfg.catalog_sync_guard.file;
    const mk = await sshRun('catalog-sync marker', readMarkerCmd(cfg.APP_DIR));
    if (mk.status !== 0) fail(2, 'could not read the catalog-sync marker on the host: ' + mk.stderr.slice(-200));
    const revs = execFileSync('git', ['-C', tree, 'log', '-n', String(BLOB_HISTORY), '--format=%H', '--', gf], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const treeBlobs = revs.map((r) => { try { return execFileSync('git', ['-C', tree, 'rev-parse', r + ':' + gf], { encoding: 'utf8' }).trim(); } catch { return ''; } });
    const gv = guardVerdict({ marker: parseMarker(mk.stdout), treeBlobs });
    log('catalog-sync guard: ' + gv.reason);
    if (!gv.ok) {
      const why = opt('allow-unsynced-catalog');
      if (!flag('allow-unsynced-catalog')) fail(2, 'CATALOG SYNC NOT IN REPO: ' + gv.reason);
      if (!why || why.startsWith('--') || why.trim().length < 5) fail(2, '--allow-unsynced-catalog needs a reason (>= 5 chars) that is logged: --allow-unsynced-catalog "<reason>"');
      const banner = '!!!!!! --allow-unsynced-catalog (reason: ' + why + '): ' + gv.reason + ' !!!!!!';
      log(banner); console.error(banner); summary.unsynced_catalog = why;
    }
  }

  // 4 lock
  const id = lockId(app);
  let lockAt = Date.now();
  if (!dry) {
    const r = await sshRun('lock', lockAcquireCmd(app, id, 45), readFileSync(join(kitRoot, 'scripts/lib/deployLock.cjs')));
    if (r.status === 3) fail(3, 'deploy lock held by another deploy; wait and rerun');
    if (r.status !== 0) fail(3, 'lock acquire failed: ' + r.stderr.slice(-200));
    lockHeld = id; summary.lock = id; lockAt = Date.now();
  }

  // 4b release cap (Q3826): after the lock, so two runs cannot both pass; before anything is sent to the host
  if (!dry && !local) {
    const cap = checkReleaseCap({ file: logFile, app, cap: appCfg.release_cap, urgentReason: urgentWhy });
    if (!cap.ok) fail(9, cap.message + '; nothing was sent (a repair of a live fault: --urgent-reason "<text>")');
    log(cap.message);
    if (urgentWhy) summary.urgent_reason = urgentWhy;
  }

  // version marker the verify step reads (health: full sha, mall: 9 chars); never written in a dry run
  if (!dry && appCfg.write_sha_file) writeFileSync(join(tree, appCfg.write_sha_file), rsha + '\n');

  // 5 relsync
  const appDir = cfg.APP_DIR, incoming = appDir + '/incoming', treeName = app + '-' + sha.slice(0, 9) + '-tree';
  const target = local ? join(local, 'incoming', treeName) : null;
  if (local) { mkdirSync(join(local, 'incoming'), { recursive: true }); }
  const liveCmd = 'd=$(readlink -f ' + appDir + '/current 2>/dev/null); [ -d "$d" ] && echo "$d"';
  const live = local ? { stdout: existsSync(join(local, 'current')) ? resolve(join(local, 'current')) : '' } : await sshRun('live release', liveCmd);
  const ld = local ? buildLinkDest(local, live.stdout) : buildLinkDest(appDir, (live.stdout || '').trim().split('\n').pop());
  if (ld.warning) log(ld.warning);
  if (!dry && !local) {
    const scriptBuf = normalizeLf(readFileSync(join(kitRoot, 'scripts/deploy/remote-release.sh'))); // LF on the host whatever autocrlf says
    const put = await sshRun('put release script', 'mkdir -p ' + incoming + ' && cat > ' + incoming + '/remote-release.sh && sha256sum ' + incoming + '/remote-release.sh | cut -c1-64', scriptBuf);
    const want = sha256Hex(scriptBuf);
    if (put.status !== 0 || !put.stdout.includes(want)) fail(6, 'remote-release.sh upload failed or hash differs (local LF hash ' + want.slice(0, 12) + ', host ' + put.stdout.trim().slice(0, 12) + ')');
  }
  const dest = local ? cyg(target) + '/' : user + '@' + host + ':' + incoming + '/' + treeName + '/';
  const rs = buildRsyncArgs({ linkDest: ld.args, excludes, dryRun: dry, sshCommand, dest });
  let rr = await runStep({ label: 'relsync' + (dry ? ' (dry)' : ''), cmd: RSYNC, args: rs, cwd: tree, env: senv, timeoutMs: 90 * 60000, stallMs: appCfg.relsync_stall_ms || 20 * 60000, log });
  const attempts = [];
  const noteAttempt = (r) => { const t = parseStats(r.stdout); attempts.push({ status: r.status, files: t.files, bytes: t.bytes }); };
  noteAttempt(rr);
  for (let attempt = 0; shouldRetryRsync(rr, attempt); attempt++) {
    if (!dry && relsyncRemainingMs(lockAt) < 6 * 60000) { log('relsync: less than 6 min left before the deploy lock goes stale (60 min); no more retries'); break; }
    log('relsync dropped the connection (exit ' + rr.status + '); retry ' + (attempt + 1) + ' of ' + MAX_RSYNC_RETRIES + ' after a pause, rsync --partial keeps what arrived');
    await new Promise((r) => setTimeout(r, 15000 * (attempt + 1)));
    rr = await runStep({ label: 'relsync retry ' + (attempt + 1) + (dry ? ' (dry)' : ''), cmd: RSYNC, args: rs, cwd: tree, env: senv, timeoutMs: dry ? 90 * 60000 : Math.min(90 * 60000, relsyncRemainingMs(lockAt)), stallMs: appCfg.relsync_stall_ms || 20 * 60000, log });
    noteAttempt(rr);
  }
  if (rr.status !== 0) fail(6, 'rsync failed: ' + rr.stderr.slice(-300));
  const st = parseStats(rr.stdout); const tot = sumAttempts(attempts); summary.files = tot.files; summary.bytes = tot.bytes; summary.attempts = tot.attempts; summary.relsync_exits = tot.exits;
  log('relsync files=' + st.files + ' bytes=' + st.bytes + ' of ' + st.total + ' link-dest=' + (ld.args[0] || 'NONE'));
  if (dry || local) { summary.ms = Date.now() - T0; log('summary ' + JSON.stringify(summary)); return; }

  // 5b ship the PC-built node_modules into the incoming tree (before relrun; the host script smoke-checks it before any swap)
  if (depsStage) {
    const nmDest = user + '@' + host + ':' + incoming + '/' + treeName + '/node_modules/';
    const liveNm = (live.stdout || '').trim().split('\n').pop();
    const nmLd = liveNm ? ['--link-dest=' + liveNm + '/node_modules/'] : [];
    const nrs = buildRsyncArgs({ linkDest: nmLd, excludes: [], dryRun: false, sshCommand, dest: nmDest });
    const dr = await runStep({ label: 'deps relsync', cmd: RSYNC, args: nrs, cwd: join(depsStage, 'node_modules'), env: senv, timeoutMs: 60 * 60000, stallMs: 15 * 60000, log });
    if (dr.status !== 0) fail(6, 'deps rsync failed: ' + dr.stderr.slice(-300));
    const dst = parseStats(dr.stdout); summary.deps_files = dst.files; summary.deps_bytes = dst.bytes;
    log('deps relsync files=' + dst.files + ' bytes=' + dst.bytes + ' of ' + dst.total);
    cfg.DEPS_SHIPPED = '1';
  }

  // the host smoke-checks node_modules on every release of an app that ships deps, not only when this run shipped them
  if (appCfg.ship_deps && !local) { cfg.DEPS_SMOKE = appCfg.ship_deps.smoke.join(','); cfg.SMOKE_SCRIPT = appCfg.ship_deps.smoke_script; }

  // 6 relrun (detached on the host) + 7 poll
  const envs = buildRemoteEnv({ ...cfg, POST_SWITCH_CMD: cfg.POST_SWITCH_CMD ? fillTemplate(cfg.POST_SWITCH_CMD, { sha: rsha }) : undefined }, rsha);
  try { recordRelease(logFile, app, 'switching', { id, sha: rsha, urgent: urgentWhy }); } catch (err) { fail(9, 'release cap: cannot write the release log, the release was not started: ' + err.message); }
  const rrun = await sshRun('relrun', 'cd ' + appDir + ' && rm -f status.json status.json.done && (' + envs + ' nohup setsid bash incoming/remote-release.sh remote incoming/' + treeName + ' > release-' + sha.slice(0, 9) + '.log 2>&1 < /dev/null &); sleep 2; echo started');
  if (rrun.status !== 0) fail(7, 'release start failed');
  let verdict = 'pending'; const until = Date.now() + 45 * 60000; let lastTail = '';
  while (Date.now() < until && verdict === 'pending') {
    await new Promise((r) => setTimeout(r, 10000));
    const p = await sshRun('poll', 'cd ' + appDir + ' && cat status.json 2>/dev/null; echo; tail -n 2 release-' + sha.slice(0, 9) + '.log 2>/dev/null | cut -c1-160', undefined, 60000);
    if (p.status === 0) { verdict = statusVerdict(p.stdout.split('\n')[0], rsha); lastTail = p.stdout.split('\n').slice(1).join(' | '); }
  }
  // 'failed' does not prove the live site was untouched (the host's exit trap writes it after a failed restart too), so its release log is asked
  let switchEvent = verdict === 'pending' ? null : 'switched'; // no answer = stays counted
  if (verdict === 'failed:failed') {
    const q = await sshRun('switch check', 'cd ' + appDir + ' && grep -c "atomic switch" release-' + sha.slice(0, 9) + '.log; true', undefined, 60000);
    if (q.status === 0 && q.stdout.trim() === '0') switchEvent = 'not-switched';
  }
  try { if (switchEvent) recordRelease(logFile, app, switchEvent, { id }); } catch (err) { log('WARNING release log not written: ' + err.message); }
  if (verdict !== 'ok') fail(7, 'release verdict ' + verdict + ' ' + lastTail);
  log('release ok');

  // 8 verify + host checks
  const pub = (e.HEALTH_PUBLIC_URL || e.PCDEPLOY_PUBLIC_URL || cfg.PUBLIC_URL || '').replace(/\/+$/, '');
  if (appCfg.verify.command) {
    const v = appCfg.verify.command.map((x) => fillTemplate(x, { sha: rsha }));
    const runVerify = (label) => runStep({ label, cmd: v[0], args: v.slice(1), cwd: tree, env: e, timeoutMs: 10 * 60000, stallMs: 3 * 60000, log });
    const logVerify = (tag, r) => { const lines = (r.stdout + '\n' + r.stderr).split('\n').map((x) => x.trimEnd()).filter(Boolean); for (const l of lines.slice(-200)) log('  ' + tag + '| ' + l); return verifyFailRows(lines); };
    let vr = await runVerify('verify');
    let rows1 = [];
    if (vr.status !== 0) {
      rows1 = logVerify('verify1', vr);
      log('WARNING verify failed (exit ' + vr.status + '); waiting ' + VERIFY_RETRY_WAIT_S + ' s (cold start after the restart?) and running it ONCE more; only the second result decides');
      await new Promise((r) => setTimeout(r, VERIFY_RETRY_WAIT_S * 1000));
      const first = vr.status;
      vr = await runVerify('verify (retry)');
      summary.verify_first = 'failed:' + first; summary.verify_first_fail_rows = rows1;
      if (vr.status !== 0) summary.verify_fail_rows = logVerify('verify2', vr);
    }
    summary.verify = vr.status === 0 ? (rows1.length || summary.verify_first ? 'ok-on-retry' : 'ok') : 'failed:' + vr.status;
    if (vr.status !== 0) log('WARNING verify failed twice; rows: ' + (summary.verify_fail_rows || []).join(' ; ').slice(0, 600));
  } else if (pub) {
    const res = await fetch(pub + appCfg.verify.sha_file + '?v=' + Date.now(), { signal: AbortSignal.timeout(20000) }).catch(() => null);
    summary.verify = res && res.ok && (await res.text()).trim() === rsha ? 'sha-match' : 'sha-mismatch';
    if (summary.verify !== 'sha-match') log('WARNING verify: public sha file does not match yet (cache?)');
  } else log('verify: no public URL configured (HEALTH_PUBLIC_URL / PCDEPLOY_PUBLIC_URL), host health check only');
  const hostFails = [];
  for (const hc of appCfg.host_checks || []) {
    const r = await sshRun('host-check ' + hc.label, hc.cmd, undefined, 60000);
    if (r.status !== 0 || !hostCheckOk(hc, r.stdout)) hostFails.push(hc.label);
  }
  summary.host_checks = hostFails.length ? 'FAILED: ' + hostFails.join('; ') : 'ok';
  if (hostFails.length) log('WARNING host checks failed: ' + hostFails.join('; '));

  // 9 purge (no warm-up after the switch: it made mall's pm2 restart, Q2049)
  if (!flag('no-purge') && appCfg.purge) {
    const win = process.platform === 'win32';
    let pr;
    if (appCfg.purge.command) {
      const pc = purgeCommand(appCfg.purge, e);
      pr = await runStep({ label: 'purge', cmd: pc[0], shell: win && pc[0] === 'npm', args: pc.slice(1), cwd: tree, env: e, timeoutMs: 5 * 60000, stallMs: 2 * 60000, log });
    } else {
      const before = (live.stdout || '').trim().split('/').pop();
      const ch = appCfg.purge.changed.map((x) => fillTemplate(x, { before, after: rsha }));
      const cr = await runStep({ label: 'purge-changed', cmd: ch[0], args: ch.slice(1), cwd: tree, env: e, timeoutMs: 5 * 60000, stallMs: 2 * 60000, log });
      const penv = { ...e }; for (const [k, from] of Object.entries(appCfg.purge.env_map || {})) if (e[from]) penv[k] = e[from];
      const plan = cr.status === 0 ? (cr.stdout.trim().split('\n').pop() || '{}') : '{}';
      pr = cr.status === 0 && before ? await runStep({ label: 'purge-cf', cmd: appCfg.purge.plan[0], args: appCfg.purge.plan.slice(1).map((x) => fillTemplate(x, { plan })), cwd: tree, env: penv, timeoutMs: 5 * 60000, stallMs: 2 * 60000, log }) : { status: cr.status ?? -1 };
      for (const f of appCfg.purge.cleanup || []) rmSync(join(tree, f), { force: true });
    }
    summary.purge = pr.status === 0 ? 'ok' : 'failed:' + pr.status;
  }
  summary.ms = Date.now() - T0; log('summary ' + JSON.stringify(summary));
} finally { await unlock(); }
}
main().catch((err) => { log('FAILED: ' + (err && err.message)); process.exit(err instanceof Abort ? err.code : 1); });
