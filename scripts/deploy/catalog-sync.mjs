#!/usr/bin/env node
// CATALOG-DATA-SYNC-01 (owner Q2276): `ops catalog-sync` updates the live shop catalog (product rows) from the owner's newest Shopee exports WITHOUT a deploy.
//   node --env-file=<ops env> scripts/deploy/catalog-sync.mjs --app mall --tree <mall checkout> --exports <dir> [--out <dir>] [--apply] [--local <dir>] [--no-purge]
// Dry run by default: builds locally, reads the live products (one read-only SELECT over ssh), writes the diff to --out and prints one summary line; sends nothing, takes no lock.
// --apply: takes the SHARED deploy lock (same ~/.deploy-lock as the deploys; not a deploy slot, not counted in the 4/day), copies ONLY shopee-products.json to ~/catalog-sync/<run>/,
//   runs the existing importer on it (--only the changed rows), reads 3 sample products back, purges the changed product pages + the pages that list products on Cloudflare, releases the lock.
// SSH settings come from the environment exactly as in pc-deploy.mjs (names only here; never printed). The mall checkout supplies the product logic (scripts/ops/catalog-sync.mjs).
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { runStep, lockId, lockAcquireCmd, lockReleaseCmd, verifyKitSums } from '../lib/pcDeploy.mjs';
import { parseArgs, assertCopyList, assertLockHeld, catalogRunId, putCmd, importCmd, importStdin, dumpCmd, parseDump, verifyReadBack, minRowsAfter, purgeArgs, writeMarkerCmd, makeMarker, dataPrPlan } from '../lib/catalogSyncOps.mjs';

const kitRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const e = process.env;
const { args, errors } = parseArgs(process.argv.slice(2));
if (errors.length) { console.error('catalog-sync: ' + errors.join('; ')); process.exit(64); }
const app = args.app, tree = resolve(args.tree), local = args.local;
const logFile = e.PCDEPLOY_LOG || join(tmpdir(), 'catalog-sync.log');
const log = (m) => { const l = new Date().toISOString() + ' [catalog-sync] ' + m; console.log(l); try { appendFileSync(logFile, l + '\n'); } catch { /* best effort */ } };
class Abort extends Error { constructor(code, m) { super(m); this.code = code; } }
const fail = (code, m) => { throw new Abort(code, m); };

async function main() {
  const kitFiles = ['scripts/deploy/catalog-sync.mjs', 'scripts/lib/catalogSyncOps.mjs', 'scripts/lib/pcDeploy.mjs', 'scripts/lib/deployLock.cjs', 'scripts/deploy/apps/' + app + '.json'];
  const bad = verifyKitSums(kitRoot, readFileSync(join(kitRoot, 'SHA256SUMS'), 'utf8'), kitFiles);
  if (bad.length && !args.allowUnpinned) fail(2, 'ops-kit files differ from SHA256SUMS: ' + bad.join(', ') + ' (run from the pinned checkout)');
  if (bad.length) { // loud on purpose (HSA review of #18)
    const banner = '!!!!!! UNPINNED OPS-KIT: ' + bad.join(', ') + ' differ from SHA256SUMS; catalog-sync runs UNREVIEWED kit code (--allow-unpinned) !!!!!!';
    log(banner); console.error(banner);
  }
  const appCfg = JSON.parse(readFileSync(join(kitRoot, 'scripts/deploy/apps/' + app + '.json'), 'utf8'));
  for (const k of appCfg.env_required || []) if (!e[k]) fail(2, 'missing ' + k + ' in the environment');
  const appDir = e[appCfg.env_map.APP_DIR];
  const pathPrefix = e[appCfg.env_map.PATH_PREFIX];
  const out = resolve(args.out || mkdtempSync(join(tmpdir(), 'catalog-sync-')));
  mkdirSync(out, { recursive: true });

  // transport (same settings as pc-deploy.mjs)
  const SSH = e.SSH_BIN || 'ssh';
  const P = app.toUpperCase() + '_SSH_';
  const host = e[P + 'HOST'] || e.SSH_HOST, user = e[P + 'USER'] || e.SSH_USER;
  const keyRaw = e[P + 'KEY'] || e.SSH_KEY_PATH;
  const keyPath = keyRaw && !/^([A-Za-z]:|[/])/.test(keyRaw) && e.PCDEPLOY_KEY_ROOT ? join(e.PCDEPLOY_KEY_ROOT, keyRaw) : keyRaw;
  const port = e[P + 'PORT'] || e.SSH_PORT || '22';
  const cyg = (p) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d) => '/cygdrive/' + d.toLowerCase()).replace(/\\/g, '/') : p);
  const tmp = mkdtempSync(join(tmpdir(), 'catalogsync-'));
  let sshOpts = [], senv = { ...e };
  if (!local) {
    if (![host, user, keyPath].every(Boolean)) fail(2, 'missing SSH_HOST / SSH_USER / SSH_KEY_PATH in the environment');
    sshOpts = ['-i', cyg(keyPath), '-p', port, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=10'];
    if (e.SSH_KEY_PASSPHRASE) { const ap = join(tmp, 'ap.cmd'); writeFileSync(ap, '@echo %SSH_PP%\r\n'); Object.assign(senv, { SSH_ASKPASS: cyg(ap), SSH_ASKPASS_REQUIRE: 'force', SSH_PP: e.SSH_KEY_PASSPHRASE, DISPLAY: 'x' }); }
  }
  const sshRun = (label, cmd, input, timeoutMs = 120000) =>
    local ? runStep({ label, cmd: 'bash', args: ['-c', cmd], cwd: local, env: { ...senv, HOME: local, DEPLOY_LOCK_FILE: join(local, '.deploy-lock') }, input, timeoutMs, log })
          : runStep({ label, cmd: SSH, args: [...sshOpts, user + '@' + host, cmd], env: senv, input, timeoutMs, log });
  const node = process.execPath;

  let lockHeld = null;
  const lockCjs = () => readFileSync(join(kitRoot, 'scripts/lib/deployLock.cjs'));
  const unlock = async () => { if (!lockHeld) return; await sshRun('unlock', lockReleaseCmd(app, lockHeld), lockCjs()); lockHeld = null; };
  process.on('SIGINT', async () => { await unlock(); process.exit(130); });

  try {
    // 1 live dump (read-only). The first read after a quiet spell has taken up to 180 s (2026-12-22), so this one read gets 6 minutes; nothing that writes is retried or lengthened.
    const dumpScript = readFileSync(join(tree, 'scripts/ops/catalog-live-dump.mjs'));
    const dump = await sshRun('live dump', dumpCmd(appDir, pathPrefix), dumpScript, 6 * 60000);
    const stages = /catalog-dump: [^\r\n]*/.exec(dump.stderr || '');
    if (stages) log(stages[0]);
    if (dump.status !== 0) fail(4, 'live dump failed: ' + dump.stderr.slice(-300));
    const liveRows = parseDump(dump.stdout);
    const livePath = join(out, 'live-dump.json');
    writeFileSync(livePath, JSON.stringify({ rows: liveRows }), 'utf8');

    // 2 build + diff (mall checkout, local, nothing sent)
    const bargs = [join(tree, 'scripts/ops/catalog-sync.mjs'), '--exports', resolve(args.exports), '--out', out, '--live', livePath];
    if (args.python) bargs.push('--python', args.python);
    if (args.exportedAt) bargs.push('--exported-at', args.exportedAt);
    const build = await runStep({ label: 'build+diff', cmd: node, args: bargs, cwd: tree, env: e, timeoutMs: 10 * 60000, log });
    if (build.status !== 0) fail(5, 'build+diff failed: ' + (build.stderr || build.stdout).slice(-400));
    const summaryLine = build.stdout.trim().split('\n').pop();
    log(summaryLine);
    const diffDoc = JSON.parse(readFileSync(join(out, 'diff.json'), 'utf8'));
    const plan = readFileSync(join(out, 'purge-plan.json'), 'utf8');
    const importIds = readFileSync(join(out, 'import-ids.txt'), 'utf8').trim().split(',').filter(Boolean);
    const exportedAt = diffDoc.exportedAt || undefined;
    const spread = /catalog-sync: export files were made[^\r\n]*/.exec(build.stderr || '');
    if (spread) log(spread[0]);
    log('export time (a price or stock MUSE observed later is kept): ' + (exportedAt ?? 'not given by this mall checkout'));
    log('prune report (DB rows absent from the build, reported only, never touched): ' + diffDoc.diff.dbOnly.length + (diffDoc.diff.dbOnly.length ? ' e.g. ' + diffDoc.diff.dbOnly.slice(0, 5).map((x) => x.itemId).join(',') : ''));
    log('diff files in ' + out);
    if (!args.apply) { log('DRY RUN: nothing was sent, no lock taken. Re-run with --apply after the diff is approved.'); return; }
    if (args.expectDiff && createHash('sha256').update(readFileSync(join(out, 'diff.json'))).digest('hex') !== args.expectDiff) fail(6, 'diff.json differs from --expect-diff (the approved diff); re-run the dry run');
    if (!importIds.length) { log('nothing changed: no import, no purge'); return; }

    // 3 shared lock
    const id = lockId(app);
    const r = await sshRun('lock', lockAcquireCmd(app, id, 45), lockCjs());
    if (r.status === 3) fail(3, 'deploy lock held by another deploy or catalog-sync; wait and rerun');
    if (r.status !== 0) fail(3, 'lock acquire failed: ' + r.stderr.slice(-200));
    lockHeld = id;

    // 4 copy ONLY the data file
    assertLockHeld(lockHeld, 'copy the data file');
    const file = join(out, 'shopee-products.json');
    assertCopyList([relative(out, file)]); // the name inside <out>: the check refuses every absolute path, and `out` is always absolute
    const body = readFileSync(file);
    const runId = catalogRunId(app);
    const put = await sshRun('put data', putCmd(appDir, runId), body, 10 * 60000);
    if (put.status !== 0 || !put.stdout.includes(createHash('sha256').update(body).digest('hex'))) fail(7, 'data file copy failed or its sha256 differs');

    // 5 import (existing importer, only the changed rows)
    assertLockHeld(lockHeld, 'import');
    const imp = await sshRun('import', importCmd(appDir, runId, importIds, pathPrefix, exportedAt), importStdin(importIds), 20 * 60000);
    const importLog = join(out, 'import.log'); // the importer's whole output; the run log keeps only its last line
    writeFileSync(importLog, imp.stdout + (imp.stderr ? '\n--- stderr ---\n' + imp.stderr : ''), 'utf8');
    log('import: ' + imp.stdout.trim().split('\n').pop());
    log('import output in ' + importLog);
    // an importer that refuses the list says "nothing written"; any other failure may have written rows, so the deploy guard must know
    if (imp.status !== 0 && /nothing written/.test(imp.stderr)) fail(8, 'import refused, nothing written (see ' + importLog + '): ' + imp.stderr.slice(-300));
    const blob = execFileSync('git', ['-C', tree, 'hash-object', '--path=data/shopee-products.json', file], { encoding: 'utf8' }).trim();
    const mk = await sshRun('write marker', writeMarkerCmd(appDir), makeMarker({ runId, blob, at: new Date().toISOString(), rows: importIds.length }));
    if (mk.status !== 0) fail(11, 'could not write the catalog-sync marker on the host (the deploy guard needs it): ' + mk.stderr.slice(-200));
    log('marker written: deploys are refused until the data PR with blob ' + blob.slice(0, 9) + ' is merged');
    if (imp.status !== 0) fail(8, 'import failed. THE DATABASE MAY BE PARTLY CHANGED; no verify, purge or data PR ran. Next: read ' + importLog + '; then open the data PR from ' + file + ' (runbook step 4; deploys stay refused until it is merged) and purge the changed pages. ' + imp.stderr.slice(-300));

    // 6 verify: row count + 3 sample products read back
    const after = parseDump((await sshRun('live dump (verify)', dumpCmd(appDir, pathPrefix), dumpScript, 360000)).stdout);
    const expectedIds = [...liveRows.map((r) => String(r.item_id)), ...(diffDoc.diff.addedIds || [])];
    const v = verifyReadBack({ sample: diffDoc.sample, rows: after, minRows: minRowsAfter(liveRows.length, diffDoc.diff.counts.added), exportedAt, expectedIds });
    log('rows that keep a newer MUSE price or stock: ' + (v.keptByMuse ?? 0));
    if (v.countOnly) log('only the row count differs: every changed row (' + diffDoc.sample.length + ') reads back right; still stopping');
    log('verify: ' + (v.ok ? 'ok (' + after.length + ' rows, ' + diffDoc.sample.length + ' changed rows read back)' : 'FAILED ' + v.failures.join('; ')));
    if (!v.ok) fail(9, 'verify failed after the import. THE DATABASE IS ALREADY CHANGED; no purge and no data PR ran. Next: check the listed rows; then open the data PR from ' + file + ' (runbook step 4; deploys stay refused until it is merged) and purge the changed pages');

    // 7 purge (changed product pages + pages that list products), from the mall checkout, token/zone only via env
    if (!args.noPurge) {
      const penv = { ...e }; for (const [k, from] of Object.entries(appCfg.purge.env_map || {})) if (e[from]) penv[k] = e[from];
      const pa = purgeArgs(plan);
      const pr = await runStep({ label: 'purge', cmd: pa[0], args: pa.slice(1), cwd: tree, env: penv, timeoutMs: 5 * 60000, stallMs: 2 * 60000, log });
      log('purge: ' + (pr.status === 0 ? 'ok' : 'FAILED exit ' + pr.status));
      if (pr.status !== 0) fail(10, 'purge failed (data is imported; purge the listed pages by hand)');
    }
    log('APPLIED: ' + summaryLine + '; verify ok; purge ' + (args.noPurge ? 'skipped' : 'ok'));
    // data PR: put the same file into the repo, so a later deploy cannot undo the sync (CATALOG-SYNC-REPO-PR-01)
    if (!args.noDataPr) {
      const wt = join(mkdtempSync(join(tmpdir(), 'catalog-pr-')), 'wt');
      const plan = dataPrPlan({ runId, date: new Date().toISOString().slice(0, 10), summary: summaryLine, worktree: wt, file });
      let prUrl = '';
      try {
        for (const [cmd, a, o] of plan.steps) {
          if (cmd === 'copy') { copyFileSync(a[0], a[1]); continue; }
          if (o && o.optional) { try { execFileSync(cmd, a, { cwd: tree, stdio: 'ignore' }); } catch { /* e.g. the label already exists */ } continue; }
          const r = execFileSync(cmd, a, { cwd: cmd === 'gh' ? wt : tree, encoding: 'utf8' });
          if (cmd === 'gh') prUrl = r.trim().split('\n').pop();
        }
        log('DATA PR OPENED: ' + prUrl + ' (merge it BEFORE the next mall deploy; the deploy refuses otherwise)');
      } catch (err) {
        const banner = '!!!!!! DATA PR NOT OPENED (' + String(err.message).split('\n')[0] + '): open it by hand from ' + file + ' (runbook step 4); deploys stay refused until it is merged !!!!!!';
        log(banner); console.error(banner); throw new Abort(12, 'data PR not opened');
      } finally {
        try { execFileSync(plan.cleanup[0], plan.cleanup[1], { cwd: tree }); } catch { /* the temp worktree stays; harmless */ }
      }
    }
  } finally { await unlock(); }
}
main().catch((err) => { log('FAILED: ' + (err && err.message)); process.exit(err instanceof Abort ? err.code : 1); });
