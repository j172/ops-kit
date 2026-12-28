// Pure helpers + the step runner for scripts/deploy/pc-deploy.mjs (DEPLOY-SHARED-01, Q2026/Q2176/Q2177).
// Nothing in here knows a host name, user, path or secret: those come from the per-app config in the checkout being deployed and from the environment.
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

// ---- rsync --link-dest (Q2025): the live release dir, so only changed files are sent.
export function buildLinkDest(appDir, livePath) {
  const base = appDir.replace(/\/+$/, '') + '/releases/';
  const p = (livePath || '').trim();
  if (p.startsWith(base) && /^[A-Za-z0-9._-]+$/.test(p.slice(base.length))) return { args: ['--link-dest=' + p + '/'], warning: null };
  return { args: [], warning: 'WARNING relsync: live release dir not found (got "' + p.slice(0, 120) + '"); sending ALL files (no --link-dest)' };
}

// `rsync --stats` output: files actually sent and bytes sent.
export function parseStats(out) {
  const num = (re) => { const m = re.exec(out || ''); return m ? Number(m[1].replace(/,/g, '')) : null; };
  return { files: num(/Number of regular files transferred: ([\d,]+)/), bytes: num(/Total transferred file size: ([\d,]+) bytes/), total: num(/Number of files: ([\d,]+)/) };
}

// ---- per-app config: KEY=VALUE lines (the checkout's scripts/deploy/release-config.<app>.env), no shell expansion.
export function parseKeyValues(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!m) throw new Error('bad config line: ' + line.slice(0, 40));
    out[m[1]] = m[2];
  }
  return out;
}

const REQUIRED = ['SITE', 'APP_DIR', 'PM2_APP', 'PORT', 'HEALTH_URL', 'SHARED_LINKS', 'KEEP_RELEASES'];
export function validateAppConfig(cfg, app) {
  const errors = [];
  if (!['mall', 'health'].includes(app)) errors.push('--app must be mall or health');
  for (const k of REQUIRED) if (!cfg[k]) errors.push('missing ' + k);
  if (app && cfg.SITE && cfg.SITE !== app) errors.push('SITE ' + cfg.SITE + ' does not match --app ' + app);
  if (cfg.PM2_HOME && !cfg.PM2_HOME.endsWith('/.pm2-' + app)) errors.push('PM2_HOME must be the ' + app + ' pm2 home');
  if (cfg.APP_DIR && !/^\/[^\s'"$`;&|]+$/.test(cfg.APP_DIR)) errors.push('APP_DIR must be a plain absolute path');
  for (const k of ['PATH_PREFIX', 'SPARE_ENV', 'MIGRATE_CMD', 'SHARED_LINKS', 'POST_SWITCH_CMD', 'DIST_DIR']) if (cfg[k] && /['`\\]|\$\(|\r|\n/.test(cfg[k])) errors.push(k + ' has characters the remote quoting does not allow');
  return errors;
}

export function healthPathOf(cfg) {
  if (cfg.HEALTH_PATH) return cfg.HEALTH_PATH;
  try { return new URL(cfg.HEALTH_URL).pathname; } catch { return '/'; }
}

// Env passed to remote-release.sh on the host (names from the script header). Values are single-quoted for the remote shell.
export function buildRemoteEnv(cfg, sha) {
  const pairs = {
    SITE: cfg.SITE, SHA: sha, APP_NAME: cfg.PM2_APP, PORT: cfg.PORT, SPARE_PORT: cfg.SPARE_PORT, HEALTH_PATH: healthPathOf(cfg),
    KEEP_RELEASES: cfg.KEEP_RELEASES, MIGRATE_CMD: cfg.MIGRATE_CMD, SHARED_LINKS: cfg.SHARED_LINKS, PATH_PREFIX: cfg.PATH_PREFIX,
    SPARE_ENV: cfg.SPARE_ENV, NPM_WAIT: cfg.NPM_WAIT || '2400', KILL_TIMEOUT_MS: cfg.KILL_TIMEOUT_MS, POST_SWITCH_CMD: cfg.POST_SWITCH_CMD,
    DEPS_SHIPPED: cfg.DEPS_SHIPPED, DEPS_SMOKE: cfg.DEPS_SMOKE, SMOKE_SCRIPT: cfg.SMOKE_SCRIPT, DIST_DIR: cfg.DIST_DIR,
  };
  const q = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
  return Object.entries(pairs).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => k + '=' + q(v)).join(' ');
}

// ---- rsync argument builders
export const SKIP_COMPRESS = 'avif/webp/jpg/jpeg/png/gif/mp4/webm/woff2/gz/zst/zip';
export function buildRsyncArgs({ linkDest = [], excludes = [], dryRun = false, sshCommand, src = './', dest }) {
  const a = ['-azc', '--no-perms', '--no-owner', '--no-group', '--partial', '--timeout=300', '--stats', '--skip-compress=' + SKIP_COMPRESS, '--itemize-changes', '--out-format=%i %n'];
  if (dryRun) a.unshift('-n');
  a.push(...linkDest, ...excludes.flatMap((x) => ['--exclude', x]));
  if (sshCommand) a.push('-e', sshCommand);
  a.push(src, dest);
  return a;
}

// ---- deploy lock (scripts/lib/deployLock.cjs, host file ~/.deploy-lock, JSON {owner,id,startedAt,expectedEndAt}); health never takes over a stale lock.
export const lockId = (app, now = Date.now()) => 'pc-' + app + '-' + Math.floor(now / 1000);
export function lockAcquireCmd(app, id, minutes = 45) {
  if (!/^[a-z0-9-]+$/.test(id) || !['mall', 'health'].includes(app)) throw new Error('bad lock id/app');
  return 'node - acquire ' + app + ' ' + id + ' ' + minutes + (app === 'health' ? ' --no-takeover' : '');
}
export const lockReleaseCmd = (app, id) => 'node - release ' + app + ' ' + id;

// ---- SHA256SUMS check of the kit's own files before a run (spec 2.3)
export function verifyKitSums(kitRoot, sumsText, files) {
  const want = new Map();
  for (const line of sumsText.split(/\r?\n/)) { const m = /^([0-9a-f]{64})\s+\*?\.?\/?(.+)$/.exec(line.trim()); if (m) want.set(m[2], m[1]); }
  const bad = [];
  for (const f of files) {
    const w = want.get(f);
    let have = null;
    try { have = createHash('sha256').update(Buffer.from(readFileSync(kitRoot + '/' + f).toString('latin1').replace(/\r\n/g, '\n'), 'latin1')).digest('hex'); } catch { /* missing = bad; CRLF checkouts hash like the LF files SHA256SUMS lists */ }
    if (!w || have !== w) bad.push(f);
  }
  return bad;
}

// ---- status.json from the host (check-status semantics: this sha AND result ok)
export function statusVerdict(text, sha) {
  let j; try { j = JSON.parse(text); } catch { return 'pending'; }
  if (!j || j.sha !== sha) return 'pending';
  if (j.result === 'ok') return 'ok';
  return j.result ? 'failed:' + j.result : 'pending';
}

// ---- step runner: every step has a hard timeout and a stall check (no output for stallMs = killed). Q2159.
export function runStep({ label, cmd, args = [], cwd, env, input, timeoutMs, stallMs = 0, shell = false, log = () => {}, onStart }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let out = '', err = '', done = false, reason = null;
    const child = spawn(cmd, args, { cwd, env, windowsHide: true, shell });
    if (onStart && child.pid) { try { onStart(child.pid); } catch (e) { log(label + ': could not record the build in the lock: ' + e.message); } }
    const finish = (code) => {
      if (done) return; done = true; clearTimeout(hard); clearInterval(idle);
      const r = { label, status: reason ? null : code, reason, stdout: out, stderr: err, ms: Date.now() - t0 };
      log(label + ' exit=' + (r.status ?? 'killed') + (reason ? ' (' + reason + ')' : '') + ' ' + r.ms + 'ms');
      resolve(r);
    };
    let last = Date.now();
    const kill = (why) => { reason = why; try { child.kill('SIGKILL'); } catch { /* already gone */ } setTimeout(() => finish(null), 500); };
    const hard = setTimeout(() => kill('timeout'), timeoutMs);
    const idle = stallMs ? setInterval(() => { if (Date.now() - last > stallMs) kill('stalled'); }, Math.min(1000, stallMs)) : null;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); // a character split over two chunks must stay whole
    child.stdout.on('data', (d) => { last = Date.now(); out += d; if (out.length > 64e6) out = out.slice(-32e6); });
    child.stderr.on('data', (d) => { last = Date.now(); err += d; if (err.length > 4e6) err = err.slice(-2e6); });
    child.on('error', (e) => { err += String(e.message); finish(-1); });
    child.on('close', (code) => finish(code));
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

// Run order and what each step needs; the CLI follows this, tests pin it.
export const STEPS = ['config', 'kit-sums', 'build', 'lock', 'relsync', 'relrun', 'poll', 'verify', 'purge', 'unlock'];

// ---- mall-style settings (no env file in the checkout): apps/<app>.json "settings" + the checkout's shared-links file + env. Host paths come from env only.
export function fillTemplate(str, vars) { return String(str).replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? '' : String(vars[k]))); }

export function configFromSettings(appCfg, { sharedLinksText = '', env = {} } = {}) {
  const cfg = { ...(appCfg.settings || {}) };
  const need = appCfg.env_required || [];
  const missing = need.filter((k) => !env[k]);
  if (missing.length) throw new Error('missing env: ' + missing.join(', '));
  for (const [k, envName] of Object.entries(appCfg.env_map || {})) if (env[envName]) cfg[k] = env[envName];
  if (appCfg.shared_links_file) cfg.SHARED_LINKS = sharedLinksText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' ');
  return cfg;
}

// Exclude list = the EXCL=( ... ) block of the checkout's own deploy workflow (no drift); `drop` entries are sent anyway (e.g. .next/static).
export function parseExcludesFromYml(yml, { drop = [], min = 0 } = {}) {
  const text = String(yml).replace(/\r\n/g, '\n');
  const start = text.indexOf('EXCL=(');
  const end = start < 0 ? -1 : text.indexOf('\n          )', start);
  if (start < 0 || end < 0) throw new Error('cannot find the EXCL=( block in the workflow file');
  const all = [...text.slice(start, end).matchAll(/--exclude "([^"]+)"/g)].map((m) => m[1]);
  if (all.length < min) throw new Error('unexpected exclude count ' + all.length + ' (< ' + min + ')');
  return all.filter((x) => !drop.includes(x));
}

// A host check passes when the command's output matches the regex.
export const hostCheckOk = (check, output) => new RegExp(check.expect, 'm').test(String(output).trim());

// ---- v2.2 helpers
// Text that goes to the host is sent with LF endings whatever the checkout's autocrlf says (a CRLF bash script breaks on the host and hashes differently).
export const normalizeLf = (buf) => Buffer.from(Buffer.from(buf).toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
export const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

// One automatic relsync retry, only for a dropped connection (rsync/ssh exit 255 or "connection reset"/"unexpectedly closed"); never for a changed-file or stall kill.
// rsync/ssh exits that mean the link dropped: 255 (ssh), 12 (error in the rsync protocol data stream, what a host-side cut looks like), 30 (timeout in data send/receive).
export const RETRY_STATUSES = [255, 12, 30];
// 2026-12-20: two health relsyncs died at 225 s / 156 s ('Timeout, server not responding') on a host at load average ~12; two retries, partial files kept
export const MAX_RSYNC_RETRIES = 2;
// The deploy lock goes stale 60 min after it is taken and is not refreshed: the whole relsync (all attempts) must end 5 min before that.
export const RELSYNC_DEADLINE_MS = 55 * 60000;
export const relsyncRemainingMs = (lockAt, now = Date.now()) => Math.max(0, RELSYNC_DEADLINE_MS - (now - lockAt));
export function shouldRetryRsync(result, attempt) {
  if (attempt >= MAX_RSYNC_RETRIES || !result || result.reason) return false;
  if (RETRY_STATUSES.includes(result.status)) return true;
  return result.status !== 0 && /connection reset|unexpectedly closed|broken pipe/i.test(String(result.stderr || ''));
}

// Tracked files the build rewrites by itself; they do not count as a dirty checkout.
export function dirtyTracked(porcelain, ignore = []) {
  return String(porcelain).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).filter((l) => !ignore.includes(l.replace(/^\S+\s+/, '')));
}

// purge command + the env-file path from the environment (names only in the repo); no env file = the command as written.
export function purgeCommand(purge, env = {}) {
  const base = [...purge.command];
  const f = purge.env_file_env && env[purge.env_file_env];
  return f && purge.env_file_flag ? [...base, purge.env_file_flag, f] : base;
}

// v2.3: the summary covers EVERY relsync attempt, not only the last one (a resumed retry only sends the rest).
export function sumAttempts(attempts) {
  const add = (k) => attempts.reduce((n, a) => n + (a[k] || 0), 0);
  return { files: add('files'), bytes: add('bytes'), attempts: attempts.length, exits: attempts.map((a) => a.status) };
}

// ---- v2.4: release review as the first client step (DEPLOY-SHARED-05, Q2178)
// The facts the review needs from the host (live release, deploy-lock) in one read-only command; output lines: LIVE=<dir basename or empty>, LOCK=present|absent.
export const reviewFactsCmd = (appDir) =>
  'd=$(readlink -f ' + appDir + '/current 2>/dev/null); echo "LIVE=$(basename "$d" 2>/dev/null)"; if [ -e ~/.deploy-lock ]; then echo LOCK=present; else echo LOCK=absent; fi';
export const parseReviewFacts = (out) => {
  const m = (k) => new RegExp('^' + k + '=(.*)$', 'm').exec(String(out || ''))?.[1]?.trim() ?? '';
  const live = m('LIVE'), lock = m('LOCK');
  return { live: /^[0-9a-f]{7,64}$/.test(live) ? live : '', lock: lock === 'present' || lock === 'absent' ? lock : '' };
};
export const extractFingerprint = (out, regex) => {
  const m = new RegExp(regex).exec(String(out || ''));
  return m && /^[0-9a-f]{8,64}$/.test(m[1]) ? m[1] : '';
};
// --approved: only these two gate kinds can be approved from the deploy command line; anything else is a usage error.
export const APPROVABLE = ['migrations', 'schedule'];
export function parseApproved(value) {
  if (value === undefined) return [];
  const kinds = String(value).split(',').map((k) => k.trim()).filter(Boolean);
  if (!kinds.length || kinds.some((k) => !APPROVABLE.includes(k))) return null;
  return [...new Set(kinds)];
}
export function buildReviewArgs({ command, from, to, lock, fingerprint, urgent, approved = [] }) {
  const args = [...command.slice(1), '--to', to, '--deploy-lock', lock];
  if (from) args.push('--from', from);
  if (fingerprint) args.push('--fingerprint', fingerprint);
  if (urgent) args.push('--urgent');
  if (approved.length) args.push('--approved', approved.join(','));
  return { cmd: command[0], args };
}
// exit 0 = SAFE; 1 = BLOCKED by a gate; anything else (usage error, crash, timeout, stall) = BLOCKED with the error: a review that cannot run never lets a deploy through.
export const reviewVerdict = (r) => (r && r.status === 0 && !r.reason ? 'SAFE' : r && r.status === 1 && !r.reason ? 'BLOCKED' : 'BLOCKED-ERROR');

// A commit that edits its own release-review script reviews itself (the review runs from the tree being deployed): warn, never block.
export const selfReviewTouched = (changedFiles, paths) => {
  const set = new Set((paths || []).map((x) => String(x).replace(/\\/g, '/')));
  return String(changedFiles || '').split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter((l) => set.has(l));
};

// ---- dependencies shipped from the PC (DEPLOY-SHARED-08 deps slice, Q2200 follow-up 2026-12-20): the shared host never runs npm.
// Linux x64 glibc production node_modules are installed in a sibling stage dir on the PC and synced into the release (--link-dest = the live node_modules).
export const depsInstallArgs = () => ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--os=linux', '--cpu=x64', '--libc=glibc'];
/** The host reuses its live node_modules only when its recorded lock hash equals this tree's AND the live release really has node_modules. */
export const depsNeeded = ({ localHash, hostHash, hostHasModules }) => !(Boolean(localHash) && hostHash === localHash && hostHasModules === true);
/** --libc does not filter optional packages (musl variants of sharp/swc came along in the pilot): these directory names are removed from the stage. */
export const isMuslPackageDir = (scopeAndName) => /^@(img|next)\/[^/]*musl[^/]*$/.test(String(scopeAndName).replace(/\\/g, '/'));
/** Loads the smoke modules from the LIVE release: a non-zero exit means its node_modules cannot be reused. Module names are validated by validSmokeList. */
export const depsSmokeCmd = (appDir, modules, pathPrefix) => 'cd ' + appDir + '/current && ' + (pathPrefix ? 'PATH="' + pathPrefix + ':$PATH" ' : '') + 'node -e \'for (const m of process.argv.slice(1)) require(m)\' ' + modules.join(' ');
/** Parses `<hash>\n[HAS]` printed by the host marker command. */
export const parseDepsMarker = (out) => { const l = String(out || '').split('\n').map((x) => x.trim()); return { hostHash: /^[0-9a-f]{64}$/.test(l[0] || '') ? l[0] : '', hostHasModules: l.includes('HAS') }; };
export const depsMarkerCmd = (appDir) => 'd=$(readlink -f ' + appDir + '/current 2>/dev/null); cat "$d/.lockhash" 2>/dev/null; echo; [ -d "$d/node_modules" ] && echo HAS; true';
export const validSmokeList = (list) => Array.isArray(list) && list.length > 0 && list.every((m) => /^[@A-Za-z0-9._/-]+$/.test(m));

// ---- verify: keep the FAIL rows and re-run once after a short wait (a cold start right after the restart made mall deploy 6 report failed:1 while a verify 2 min later passed)
export const VERIFY_RETRY_WAIT_S = 30;
export const verifyFailRows = (lines) => [...new Set(lines.map((l) => String(l).trim()).filter((l) => /\b(FAIL|FAILED|ERROR)\b|^not ok|^✗|^x /i.test(l)))].slice(0, 40);

// ---- build-output check (ISR-LOCALHOST-CANONICAL-01): the checkout's own script reads the built tree before anything is sent to the host. A tree without it is
// logged and let through. A dry run only warns: it does not build, so the tree on disk may be old or unbuilt.
export const OUTPUT_CHECK = 'scripts/ops/check-build-output.mjs';
export const OUTPUT_CHECK_OK = 'check-build-output: ok';
export async function runOutputCheck({ tree, dry = false, log = () => {} }) {
  const script = join(tree, OUTPUT_CHECK);
  if (!existsSync(script)) { log('build-output check skipped: ' + OUTPUT_CHECK + ' is not in the tree'); return { result: 'skipped', detail: '' }; }
  const r = await runStep({ label: 'build-output check', cmd: process.execPath, args: [script, tree], cwd: tree, timeoutMs: 10 * 60000, log });
  // Exit 0 alone proves nothing: run through a junction, the script's own "am I the command" test can be false, so it checks nothing and exits 0.
  const saidOk = String(r.stdout || '').split(/\r?\n/).some((l) => l.trim() === OUTPUT_CHECK_OK);
  if (r.status === 0 && saidOk) return { result: 'ok', detail: '' };
  if (r.status === 0) return { result: dry ? 'warning' : 'failed', detail: 'the script exited 0 without the line "' + OUTPUT_CHECK_OK + '": it checked nothing' };
  const detail = String(r.stderr || r.stdout || r.reason || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('at ')).join(' | ').slice(-600); // stack lines would push the message out
  return { result: dry ? 'warning' : 'failed', detail };
}
