// Pure helpers for scripts/deploy/catalog-sync.mjs (CATALOG-DATA-SYNC-01, owner Q2276): update the shop's PRODUCT DATA on the live site without a deploy.
// Nothing here knows a host, user or secret. The product logic (build, diff, purge plan) lives in the mall repo (scripts/ops/catalog-sync.mjs, scripts/lib/catalogSync.mjs).
// Safety contract (tests pin it): dry run is the default and sends nothing; --apply needs the SHARED deploy lock; the ONLY file copied to the host is shopee-products.json,
// into ~/catalog-sync/<run id>/ (never into a release dir); the host import is the existing scripts/import-catalog.js; nothing is deleted on the host.

export const REMOTE_DATA_DIR = 'catalog-sync';
export const ALLOWED_COPY = Object.freeze(['shopee-products.json']);
export const SAMPLE_COUNT = 3;

export function parseArgs(argv) {
  const opt = (n) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  const flag = (n) => argv.includes('--' + n);
  const a = { app: opt('app') ?? 'mall', tree: opt('tree'), exports: opt('exports'), out: opt('out'), apply: flag('apply'), python: opt('python'), local: opt('local'), allowUnpinned: flag('allow-unpinned'), noPurge: flag('no-purge'), expectDiff: opt('expect-diff') };
  const errors = [];
  if (a.app !== 'mall') errors.push('--app must be mall (catalog-sync is mall only)');
  if (!a.tree) errors.push('--tree <mall checkout> is required');
  if (!a.exports) errors.push('--exports <dir with the mass_update_*.xlsx files> is required');
  return { args: a, errors };
}

/** Throws unless every path to copy is one of the allowed data files (no code, no release dir). */
export function assertCopyList(names) {
  const bad = names.filter((n) => !ALLOWED_COPY.includes(String(n).replace(/\\/g, '/').split('/').pop()) || /(^|[\\/])\.\.([\\/]|$)/.test(String(n)) || /^(\/|[A-Za-z]:)/.test(String(n)));
  if (bad.length) throw new Error('refusing to copy non-data path(s): ' + bad.join(', '));
  return names;
}

/** --apply without a held lock is a bug, not a mode: every write step calls this first. */
export function assertLockHeld(lockHeld, step) {
  if (!lockHeld) throw new Error('refusing to ' + step + ' without the shared deploy lock');
}

export const runDir = (appDir, runId) => appDir.replace(/\/+$/, '') + '/' + REMOTE_DATA_DIR + '/' + runId;
export const catalogRunId = (app, now = Date.now()) => 'catalog-' + app + '-' + Math.floor(now / 1000);

/** Remote command: create the run dir and write stdin to the one data file, then print its sha256 (the client compares it with the local one). */
export function putCmd(appDir, runId) {
  if (!/^[a-z0-9-]+$/.test(runId)) throw new Error('bad run id');
  const d = runDir(appDir, runId);
  return 'mkdir -p ' + d + ' && cat > ' + d + '/shopee-products.json && sha256sum ' + d + '/shopee-products.json';
}

/** Remote command: the existing importer, from the LIVE release, on the copied file, for the changed canonical ids only. Read-only to the code tree; upserts product rows. */
export function importCmd(appDir, runId, importIds) {
  const ids = importIds.filter((x) => /^[0-9A-Za-z._:-]+$/.test(x));
  if (ids.length !== importIds.length) throw new Error('unsafe canonical id in the import list');
  if (!ids.length) throw new Error('nothing to import');
  return 'cd ' + appDir.replace(/\/+$/, '') + '/current && NODE_ENV=production node scripts/import-catalog.js --catalog ' + runDir(appDir, runId) + '/shopee-products.json --only ' + ids.join(',');
}

/** Remote command that streams the mall repo's read-only dump script (stdin) in the live release dir. */
export const dumpCmd = (appDir) => 'cd ' + appDir.replace(/\/+$/, '') + '/current && node -';

/** Last JSON line of the dump's stdout (anything above it is noise such as load-env notices). */
export function parseDump(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const j = JSON.parse(lines[i]); if (j && Array.isArray(j.rows)) return j.rows; } catch { /* not the JSON line */ }
  }
  throw new Error('live dump printed no JSON rows');
}

/** Row count + sample read-back after the import. `sample` = [{itemId, slug, price, image}] from the local build; `rows` = the fresh live dump; `expectedCount` = rows the build says exist (dump rows with match_status catalog). */
export function verifyReadBack({ sample, rows, minRows }) {
  const byId = new Map(rows.map((r) => [String(r.item_id), r]));
  const failures = [];
  if (rows.length < minRows) failures.push('row count ' + rows.length + ' < ' + minRows);
  for (const s of sample) {
    const r = byId.get(s.itemId);
    if (!r) { failures.push(s.itemId + ' missing in the DB'); continue; }
    if (Number(r.price) !== Number(s.price)) failures.push(s.itemId + ' price ' + r.price + ' != ' + s.price);
    let imgs = r.images; if (typeof imgs === 'string') { try { imgs = JSON.parse(imgs); } catch { imgs = []; } }
    if (s.image && !(Array.isArray(imgs) && imgs[0] === s.image)) failures.push(s.itemId + ' first image differs');
  }
  return { ok: failures.length === 0, failures };
}

/** Lower bound for the verify: never fewer rows than the live DB had minus the rows the build omits (they stay, nothing is deleted). */
export const minRowsAfter = (liveCount, addedCount) => liveCount + addedCount;

/** The purge call: cfPurge.mjs with the plan file's JSON, run from the mall checkout (same script the deploy uses; token and zone only via env). */
export function purgeArgs(planJson) {
  const plan = JSON.stringify(JSON.parse(planJson));
  return ['node', 'scripts/lib/cfPurge.mjs', '--plan', plan];
}
