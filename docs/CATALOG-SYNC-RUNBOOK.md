# catalog-sync runbook (CATALOG-DATA-SYNC-01, owner Q2276)

`ops catalog-sync` updates the shop's product rows (price, stock, images, description, category) on the live site WITHOUT a deploy. mall only. It is not a deploy slot and does not count in the 4/day; it takes the same shared deploy lock.

## Steps (who: SA or SA2 with the ops env; PGs never run it on the host)
1. Get the owner's newest Shopee `mass_update_basic_info_*.xlsx`, `mass_update_sales_info_*.xlsx` and `mass_update_media_info_*.xlsx` into one folder (`<exports>`). Keep Shopee's file names: the export time is read from them (the oldest of the sales and basic files, Taiwan time) and passed to the importer, so a price or stock MUSE observed later than the export is kept. A sales or basic file without a readable time stops the run; then pass `--exported-at <ISO time with a zone>`.
2. DRY RUN (default, sends nothing, no lock):
   `node --env-file=<ops env> scripts/deploy/catalog-sync.mjs --app mall --tree <mall checkout at origin/main> --exports <exports> --out <out>`
   Read the one summary line and `<out>/diff.json` (counts, price changes, DB rows absent from the build = report only, never touched). Approve or reject the diff.
3. APPLY the approved diff: same command plus `--apply --expect-diff <sha256 of <out>/diff.json>`. It takes the shared lock, copies ONLY `shopee-products.json`, imports the changed rows, reads 3 samples back (no purge if that fails), purges the changed product pages and the pages that list products, releases the lock. A long id list is sent to the host on stdin, never on the SSH command line. The importer's whole output is in `<out>/import.log`; after exit 8 read it first: unless it says "nothing written", the database may be partly changed, the marker is set, and no purge or data PR ran (open the data PR by hand as in step 4 and purge the changed pages).
4. DATA PR (automatic; merging it is mandatory): after `--apply` the command writes a marker on the host (`catalog-sync/last-sync.json`, the git blob sha of the synced file) and opens a data PR by itself (branch `sync/<run id>` off origin/main, label `catalog-sync`, body = run id + the applied diff counts, only `data/shopee-products.json`). `--no-data-pr` skips the PR but NOT the marker. If the PR cannot be opened it prints a loud banner and exits 12; open it by hand from `<out>/shopee-products.json`.
   MERGE IT BEFORE THE NEXT MALL DEPLOY. `pc-deploy.mjs` (mall) reads the marker before taking the lock and fails (exit 2, "CATALOG SYNC NOT IN REPO") while the marker's blob is not in the last 40 commits of `data/shopee-products.json` in the tree being deployed. `--allow-unsynced-catalog "<reason>"` overrides it (SA2 only; the reason is mandatory and is logged in the banner and the summary field `unsynced_catalog`); use it only knowing the deploy may undo the sync.
   Why: the sync changes the database only. A later deploy whose import plan is FULL (importer, `src/db`, `src/data`, a migration changed, or the plan is missing or stale) re-imports every row from the repo copy; an incremental deploy does the same for any synced row it touches.
5. Prune: DB rows the build omits are listed in the dry run, never deleted. Setting `listed=0` for the owner-confirmed drop list waits for MSS-02 (`listed` column).

## What it cannot change
- iOPEN prices: they live in `src/data/iopenmallMapping.json`, which is bundled into the build (`src/lib/iopenmall.ts` imports it). Changing them needs a normal data PR and a deploy. The dry run prints no iOPEN change; do not expect one.
- Anything that is code, images on disk, or the YouTube playlist products' mapping.

## Exit codes
2 kit files differ from SHA256SUMS or env missing; 3 deploy lock held; 4 live dump failed; 5 build/diff failed; 6 diff differs from `--expect-diff`; 7 data copy failed; 8 import failed; 9 verify failed (purge NOT run); 10 purge failed (data is imported; purge the pages by hand); 11 marker could not be written; 12 data PR not opened (marker is set, deploys stay refused until it is merged); 64 usage.

## Host node
Every remote `node` call is prefixed with `export PATH="$PCDEPLOY_PATH_PREFIX:$PATH"` (the host's default node is too old); a missing prefix is refused.

## Unpinned kit
`--allow-unpinned` prints a loud banner (stderr and log) in both `pc-deploy.mjs` and `catalog-sync.mjs`; `pc-deploy` also records it in the summary.
