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
  const a = { app: opt('app') ?? 'mall', tree: opt('tree'), exports: opt('exports'), out: opt('out'), apply: flag('apply'), python: opt('python'), local: opt('local'), allowUnpinned: flag('allow-unpinned'), noPurge: flag('no-purge'), noDataPr: flag('no-data-pr'), expectDiff: opt('expect-diff') };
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
/** Non-interactive ssh has an old default node: the host's PCDEPLOY_PATH_PREFIX (nvm v22 bin dir, may contain $HOME) goes first on PATH, same as remote-release.sh. */
export function pathPrefixCmd(prefix) {
  if (!prefix) throw new Error('PATH_PREFIX is required (the host default node is too old)');
  if (/['"`\\]|\$\(|[\r\n;&|]/.test(prefix)) throw new Error('PATH_PREFIX has characters the remote quoting does not allow');
  return 'export PATH="' + prefix + ':$PATH" && ';
}

/**
 * MSS-FRESH-PRICE-01: when the owner exported the data, from the file names (mass_update_{sales,basic}_info_*_YYYYMMDDHHmmss.xlsx, Taiwan time). The OLDEST of them, so
 * nothing newer than the data is claimed; the media file is ignored. Null when there is no such file or one has no readable time: then nothing is passed.
 */
export function exportedAtFromNames(names) {
  const data = names.filter((n) => /^mass_update_(sales|basic)_info_.*\.xlsx$/.test(n));
  const times = data.map((n) => {
    const m = /_(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.xlsx$/.exec(n);
    if (!m) return null;
    const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
    const ms = Date.parse(iso + 'Z'); // round trip: refuses month 13 and the like
    return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(iso) ? iso + '+08:00' : null;
  });
  return data.length && times.every(Boolean) ? times.sort()[0] : null;
}

export function importCmd(appDir, runId, importIds, pathPrefix, exportedAt = null) {
  if (exportedAt !== null && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+08:00$/.test(exportedAt)) throw new Error('unsafe export time');
  const ids = importIds.filter((x) => /^[0-9A-Za-z._:-]+$/.test(x));
  if (ids.length !== importIds.length) throw new Error('unsafe canonical id in the import list');
  if (!ids.length) throw new Error('nothing to import');
  return pathPrefixCmd(pathPrefix) + 'cd ' + appDir.replace(/\/+$/, '') + '/current && NODE_ENV=production node scripts/import-catalog.js --catalog ' + runDir(appDir, runId) + '/shopee-products.json --only ' + ids.join(',') + (exportedAt ? ' --exported-at ' + exportedAt : '');
}

/** Remote command that streams the mall repo's read-only dump script (stdin) in the live release dir. */
export const dumpCmd = (appDir, pathPrefix) => pathPrefixCmd(pathPrefix) + 'cd ' + appDir.replace(/\/+$/, '') + '/current && node -';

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

// ---- repo/DB drift guard (CATALOG-SYNC-REPO-PR-01, SA2 + HSA review of #18) ----
// A sync changes the DATABASE only. Until the synced shopee-products.json is merged into the repo, any deploy that re-imports a row from the repo copy would undo the sync.
// So: after a successful import the sync writes a marker on the host (the git blob sha of the synced file, computed with the repo's own filters) and opens the data PR;
// pc-deploy refuses to deploy while that blob is not in the recent history of the file in the tree being deployed.
export const MARKER_FILE = 'last-sync.json';
export const BLOB_HISTORY = 40;
export const markerPath = (appDir) => appDir.replace(/\/+$/, '') + '/' + REMOTE_DATA_DIR + '/' + MARKER_FILE;
export const readMarkerCmd = (appDir) => 'cat ' + markerPath(appDir) + ' 2>/dev/null || true';
export function writeMarkerCmd(appDir) {
  const p = markerPath(appDir);
  return 'mkdir -p ' + appDir.replace(/\/+$/, '') + '/' + REMOTE_DATA_DIR + ' && cat > ' + p + '.tmp && mv ' + p + '.tmp ' + p;
}
export function makeMarker({ runId, blob, at, rows }) {
  if (!/^[0-9a-f]{40}$/.test(String(blob))) throw new Error('marker needs a git blob sha');
  return JSON.stringify({ runId, blob, at, rows }) + '\n';
}
export function parseMarker(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  try { const m = JSON.parse(t); return m && /^[0-9a-f]{40}$/.test(String(m.blob)) ? m : null; } catch { return null; }
}
/** marker = parsed host marker (null = no sync ever recorded); treeBlobs = git blob shas of the data file in the last BLOB_HISTORY commits of the tree being deployed. */
export function guardVerdict({ marker, treeBlobs }) {
  if (!marker) return { ok: true, reason: 'no catalog sync recorded on the host' };
  if (treeBlobs.includes(marker.blob)) return { ok: true, reason: 'the synced catalog (run ' + marker.runId + ') is in this tree' };
  return { ok: false, reason: 'catalog sync ' + marker.runId + ' (' + marker.at + ') is newer than the data file in this tree: merge its data PR first (docs/CATALOG-SYNC-RUNBOOK.md step 4), or pass --allow-unsynced-catalog "<reason>" (SA2 only; the reason is logged) and accept that this deploy may undo the sync' };
}

/** The data PR the sync opens after --apply: a throwaway worktree off origin/main, the one file, a branch push (never main), `gh pr create`. Pure: returns the argv lists the command runs in order. */
export function dataPrPlan({ runId, date, summary, worktree, file }) {
  if (!/^catalog-mall-\d+$/.test(runId)) throw new Error('bad run id');
  const branch = 'sync/' + runId; // ticket CATALOG-SYNC-REPO-PR-01: sync/catalog-<runid> (run ids are catalog-mall-<ts>)
  return {
    branch,
    steps: [
      ['git', ['fetch', '-q', 'origin', 'main']],
      ['git', ['worktree', 'add', '-q', '--detach', worktree, 'origin/main']],
      ['copy', [file, worktree + '/data/shopee-products.json']],
      ['git', ['-C', worktree, 'add', 'data/shopee-products.json']],
      ['git', ['-C', worktree, 'commit', '-q', '-m', 'data: catalog sync ' + date + ' (' + runId + ')']],
      ['git', ['-C', worktree, 'push', '-q', 'origin', 'HEAD:refs/heads/' + branch]],
      ['gh', ['label', 'create', 'catalog-sync', '--color', '0e8a16', '--description', 'catalog sync data PR: merge before the next mall deploy'], { optional: true }], // fails harmlessly when the label exists
      ['gh', ['pr', 'create', '--base', 'main', '--head', branch, '--label', 'catalog-sync', '--title', 'data: catalog sync ' + date, '--body', 'Run id: ' + runId + '\nApplied diff: ' + summary + '\n\nCatalog sync ' + runId + ' was applied to the live DB without a deploy. This PR puts the same file into the repo so a later deploy cannot undo it. MERGE BEFORE THE NEXT MALL DEPLOY (the deploy refuses otherwise).']],
    ],
    cleanup: ['git', ['worktree', 'remove', worktree]],
  };
}
