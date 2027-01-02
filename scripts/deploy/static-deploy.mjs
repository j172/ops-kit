#!/usr/bin/env node
// Upload of a finished static folder over SSH into a web folder shared with other sites (DEPLOY-SHARED-07; Q2196, Q2804). First use: Index.
//   node static-deploy.mjs --app index --from <built folder> --manifest <manifest.tsv> --sha <full sha> --dry-run   list what would be written, write nothing
//   node static-deploy.mjs --app index --from <built folder> --manifest <manifest.tsv> --sha <full sha>             back up, then write (assets first, entry files last)
//   node static-deploy.mjs --app index --rollback [<run id>]                                                        put the overwritten files back (no id: all runs of the newest release)
//   --tree <checkout>: also check that it stands at --sha with no tracked change
//   --local <dir>: a throwaway folder stands in for the host (tests)
// It builds nothing and deletes nothing. Settings from the environment, as for pc-deploy: SSH_HOST, SSH_USER, SSH_PORT, SSH_KEY_PATH (or INDEX_SSH_*),
// optional SSH_KEY_PASSPHRASE, SSH_BIN, RSYNC_BIN. Secret values are never printed. Not in this version: build, checks of the live pages, Cloudflare purge,
// IndexNow, .htaccess repair.
import { readFileSync, writeFileSync, statSync, readdirSync, mkdtempSync, mkdirSync, copyFileSync, existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runStep, verifyKitSums, dirtyTracked } from '../lib/pcDeploy.mjs';
import { checkReleaseCap, recordRelease, releaseLogFile, urgentReason } from '../lib/releaseCap.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const kitRoot = resolve(here, '../..');

export const buildFileList = (out) => {
  const files = {};
  const walk = (rel) => {
    for (const e of readdirSync(join(out, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) files[p] = createHash('sha256').update(readFileSync(join(out, p))).digest('hex');
      else throw new Error(`not a plain file in the built folder: ${p}`);
    }
  };
  walk('');
  return files;
};

/** manifest.tsv (sha256, size, path; tab) must name exactly the files of the folder, each with that content. Returns the differences. */
export const manifestDiff = (text, out, files) => {
  const listed = new Map();
  for (const line of text.replace(/\r/g, '').split('\n').filter(Boolean)) {
    const [sum, size, ...rest] = line.split('\t');
    listed.set(rest.join('\t'), { sum, size: Number(size) });
  }
  const bad = [];
  for (const [p, sum] of Object.entries(files)) {
    const m = listed.get(p);
    if (!m) bad.push('not in the manifest: ' + p);
    else if (m.sum !== sum || m.size !== statSync(join(out, p)).size) bad.push('differs from the manifest: ' + p);
  }
  for (const p of listed.keys()) if (!(p in files)) bad.push('only in the manifest: ' + p);
  return bad;
};

/** Taipei times in which the other jobs of the host run: no write starts then. */
export const quietWindow = (now) => {
  const m = (Math.floor(now / 60000) + 8 * 60) % 1440;
  return (m >= 355 && m < 385) || (m >= 775 && m < 790);
};

export async function staticDeploy(argv, { env = process.env, log = (s) => console.log(s), now = Date.now, step = runStep } = {}) {
  const opt = (n) => { const i = argv.indexOf('--' + n); const v = i < 0 ? undefined : argv[i + 1]; return v && !v.startsWith('--') ? v : undefined; };
  const flag = (n) => argv.includes('--' + n);
  const app = opt('app'), local = opt('local') && resolve(opt('local'));
  const stop = (code, message) => { log('STOP: ' + message); return { code, error: message }; };
  if (!app || !/^[a-z0-9-]+$/.test(app)) return stop(64, 'usage: --app index --from <dir> --manifest <tsv> --sha <sha> [--dry-run] | --app index --rollback [<run id>]');
  const cfgPath = join(here, 'apps', app + '.json');
  if (!existsSync(cfgPath)) return stop(64, 'no app settings for ' + app);
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  if (cfg.kind !== 'static') return stop(64, app + ' is not a static app');
  const urgentWhy = urgentReason(argv);
  if (urgentWhy === null) return stop(64, '--urgent-reason needs a reason (>= 5 chars)');
  const logFile = releaseLogFile(env);
  const kit = ['scripts/deploy/static-deploy.mjs', 'scripts/deploy/static-apply.cjs', 'scripts/lib/pcDeploy.mjs', 'scripts/lib/releaseCap.mjs','scripts/lib/deployLock.cjs', `scripts/deploy/apps/${app}.json`];
  const badSums = verifyKitSums(kitRoot, readFileSync(join(kitRoot, 'SHA256SUMS'), 'utf8'), kit);
  if (badSums.length && !flag('allow-unpinned')) return stop(2, 'ops-kit files differ from SHA256SUMS: ' + badSums.join(', ') + ' (run from the pinned checkout)');
  if (badSums.length) log('!!!!!! UNPINNED OPS-KIT: ' + badSums.join(', ') + ' !!!!!!');

  // transport: the host, or a throwaway folder
  const cyg = (p) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d) => '/cygdrive/' + d.toLowerCase()).replace(/\\/g, '/') : p);
  const RSYNC = env.RSYNC_BIN || 'rsync', SSH = env.SSH_BIN || 'ssh';
  let ssh = null;
  if (!local) {
    const P = app.toUpperCase().replace(/-/g, '_') + '_SSH_';
    const host = env[P + 'HOST'] || env.SSH_HOST, user = env[P + 'USER'] || env.SSH_USER, port = env[P + 'PORT'] || env.SSH_PORT || '22';
    const keyRaw = env[P + 'KEY'] || env.SSH_KEY_PATH;
    const key = keyRaw && !/^([A-Za-z]:|[\/])/.test(keyRaw) && env.PCDEPLOY_KEY_ROOT ? join(env.PCDEPLOY_KEY_ROOT, keyRaw) : keyRaw;
    if (!host || !user || !key) return stop(2, 'missing SSH_HOST / SSH_USER / SSH_KEY_PATH in the environment');
    const options = ['-i', cyg(key), '-p', port, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=10'];
    const childEnv = { ...env };
    if (env.SSH_KEY_PASSPHRASE) {
      const askpass = join(mkdtempSync(join(tmpdir(), 'staticdeploy-')), 'ap.cmd');
      writeFileSync(askpass, '@echo %SSH_PP%\r\n');
      Object.assign(childEnv, { SSH_ASKPASS: cyg(askpass), SSH_ASKPASS_REQUIRE: 'force', SSH_PP: env.SSH_KEY_PASSPHRASE, DISPLAY: 'x' });
    }
    ssh = { options, target: user + '@' + host, env: childEnv };
  }
  const node = cfg.host_node || 'node';
  const onHost = (label, nodeArgs, input, timeoutMs = 300000) => local
    ? step({ label, cmd: process.execPath, args: nodeArgs, cwd: local, env: { ...env, HOME: local, DEPLOY_LOCK_FILE: join(local, '.deploy-lock') }, input, timeoutMs, log })
    : step({ label, cmd: SSH, args: [...ssh.options, ssh.target, [node, ...nodeArgs].join(' ')], env: ssh.env, input, timeoutMs, log });
  const applySource = readFileSync(join(here, 'static-apply.cjs'), 'utf8');
  const call = async (label, input) => {
    const r = await onHost(label, ['-'], `${applySource}\nmain(${JSON.stringify({ web_root: cfg.web_root, state_dir: cfg.state_dir, protected: cfg.protected, ...input })});\n`);
    const line = r.stdout.split('\n').reverse().find((l) => l.startsWith('RESULT '));
    return line ? JSON.parse(line.slice(7)) : { ok: false, unknown: true, error: `no answer from the host (${r.status ?? r.reason}) ${r.stderr.slice(-300)}` };
  };
  const lockSource = readFileSync(join(kitRoot, 'scripts/lib/deployLock.cjs'));
  const id = `${new Date(now()).toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${app}`;
  const locked = async (work, runId = id) => {
    // the one lock mall and health deploys take; a held lock is never taken over. The way back uses the id of the run
    // it takes back, so the lock that very run left behind lets it through and any other lock stops it.
    const got = await onHost('lock', ['-', 'acquire', app, runId, String(cfg.lock_minutes), '--no-takeover'], lockSource);
    if (got.status !== 0) return stop(3, 'the shared deploy lock is held (or could not be taken): ' + (got.stderr || got.stdout).trim().slice(-200));
    const state = { keep: false };
    try { return await work(state); } finally {
      // without an answer the host program may still be writing: the lock stays
      if (!state.keep) await onHost('unlock', ['-', 'release', app, runId], lockSource);
      else log(`THE DEPLOY LOCK IS LEFT IN PLACE (${app} ${runId}). When no write is running any more, release it on the host: node - release ${app} ${runId} < scripts/lib/deployLock.cjs`);
    }
  };

  if (flag('rollback')) {
    const asked = opt('rollback');
    const found = await call('target', { op: 'target', id: asked });
    if (!found.ok) return stop(1, found.error);
    return locked(async (state) => {
      const r = await call('back', { op: 'back', id: asked });
      if (r.unknown) { state.keep = true; return stop(1, `UNKNOWN, the way back may be half done; run --rollback${asked ? ' ' + asked : ''} again. ${r.error}`); }
      if (r.busy) state.keep = true;
      if (!r.ok) return stop(1, r.error);
      log(`way back done: run ${r.runs.join(' + ')}, ${r.restored} files restored; ${r.leftInPlace.length} files that were new stay in place`);
      for (const f of r.leftInPlace) log(`  stays  ${f}`);
      return { code: 0, ...r };
    }, found.ids[found.ids.length - 1]);
  }

  const sha = opt('sha'), tree = opt('tree') && resolve(opt('tree')), out = opt('from') && resolve(opt('from')), manifest = opt('manifest');
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) return stop(64, '--sha takes the full 40-char sha');
  if (!out || !existsSync(out)) return stop(64, '--from takes the built folder');
  if (!manifest || !existsSync(manifest)) return stop(64, '--manifest takes the manifest.tsv of that build');
  if (tree) {
    const git = (...a) => execFileSync('git', ['-C', tree, ...a], { encoding: 'utf8' });
    if (git('rev-parse', 'HEAD').trim() !== sha) return stop(2, 'checkout HEAD is not ' + sha.slice(0, 9));
    const dirty = dirtyTracked(git('status', '--porcelain', '--untracked-files=no'), cfg.ignore_dirty || []);
    if (dirty.length) return stop(2, 'checkout has tracked changes: ' + dirty.slice(0, 5).join(', '));
  }
  const missing = cfg.must_exist.filter((f) => !existsSync(join(out, f)));
  if (missing.length) return stop(5, 'built folder is missing: ' + missing.join(', '));
  const files = buildFileList(out);
  const differences = manifestDiff(readFileSync(manifest, 'utf8'), out, files);
  if (differences.length) return stop(5, `the folder and the manifest differ (${differences.length}): ${differences.slice(0, 5).join('; ')}`);

  const plan = await call('plan', { op: 'plan', files, sha });
  if (!plan.ok) return stop(1, plan.error);
  log(`plan for ${sha.slice(0, 12)}: ${plan.create.length} new, ${plan.change.length} changed, ${plan.same} already the same, ${plan.refused.length} refused`);
  for (const [label, list] of [['new', plan.create], ['changed', plan.change], ['REFUSED', plan.refused]]) for (const f of list) log(`  ${label}  ${f}`);
  if (plan.refused.length) return stop(1, 'the built folder names paths that may not be written; nothing was written');
  if (flag('dry-run') || flag('dry')) { log('DRY RUN: nothing written.'); return { code: 0, dry: true, ...plan }; }
  if (quietWindow(now())) return stop(4, 'no write starts 05:55-06:25 or 12:55-13:10 Taipei');
  const changed = [...plan.create, ...plan.change];
  if (!changed.length) { log('nothing to write'); return { code: 0, written: 0 }; }

  if (!tree) log(`NOTE: --sha ${sha.slice(0, 12)} is a label only, not checked against a checkout (--tree)`);
  // after a retry, an id takes back that run only
  const wayBack = plan.earlier.length
    ? `--rollback (no id: to before ${plan.earlier[0]}, the first run of this release; --rollback ${id} takes back this run only)`
    : `--rollback ${id}`;
  return locked(async (state) => {
    // release cap (Q3826): under the lock, before anything is sent. A way back (--rollback) is not a release.
    if (!local) {
      const cap = checkReleaseCap({ file: logFile, app, cap: cfg.release_cap, urgentReason: urgentWhy, now: now() });
      if (!cap.ok) return stop(9, cap.message + '; nothing was sent (a repair of a live fault: --urgent-reason "<text>")');
      log(cap.message);
    }
    const staged = await call('stage', { op: 'stage', id });
    if (!staged.ok) return stop(1, staged.error);
    const incoming = `${cfg.state_dir}/incoming/${id}`;
    if (local) {
      for (const f of changed) { mkdirSync(dirname(join(local, incoming, f)), { recursive: true }); copyFileSync(join(out, f), join(local, incoming, f)); }
    } else {
      // names go on stdin, so ! ( [ in a file name need no quoting
      const r = await step({ label: 'upload', cmd: RSYNC, args: ['-az', '--no-perms', '--no-owner', '--no-group', '--timeout=120', '--files-from=-', '-e', SSH + ' ' + ssh.options.join(' '), cyg(out) + '/', ssh.target + ':' + incoming + '/'], env: ssh.env, input: changed.join('\n') + '\n', timeoutMs: 600000, log });
      if (r.status !== 0) return stop(1, 'upload failed: ' + r.stderr.slice(-300));
    }
    if (!local) {
      try { mkdirSync(dirname(logFile), { recursive: true }); recordRelease(logFile, app, 'switching', { id, sha, urgent: urgentWhy }, now()); }
      catch (err) { return stop(9, 'release cap: cannot write the release log, nothing was written to the site: ' + err.message); }
    }
    const done = await call('apply', { op: 'apply', id, sha, files });
    if (!local && !done.unknown) {
      try { recordRelease(logFile, app, done.ok || done.written ? 'switched' : 'not-switched', { id }, now()); }
      catch (err) { log('WARNING release log not written: ' + err.message); }
    }
    if (done.unknown) {
      state.keep = true;
      return stop(1, `UNKNOWN, files may be written (pages too); look at the site, then ${wayBack} if needed. A file ending .tmp-${id} may be left in the web folder. ${done.error}`);
    }
    if (!done.ok) return stop(1, `${done.error}. Files written: ${done.written ?? 0}; pages already written: ${done.pagesWritten ? 'YES' : 'no'}${done.id ? `; take it back with ${wayBack}` : ''}`);
    log(`written ${done.written} (${done.created} new, ${done.changed} changed). Way back: ${wayBack}`);
    return { code: 0, ...done };
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  staticDeploy(process.argv.slice(2)).then((r) => { process.exitCode = r.code; }, (e) => { console.error('STOP: ' + e.message); process.exitCode = 1; });
}
