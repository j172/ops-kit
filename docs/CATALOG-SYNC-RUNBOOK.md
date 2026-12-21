# catalog-sync runbook (CATALOG-DATA-SYNC-01, owner Q2276)

`ops catalog-sync` updates the shop's product rows (price, stock, images, description, category) on the live site WITHOUT a deploy. mall only. It is not a deploy slot and does not count in the 4/day; it takes the same shared deploy lock.

## Steps (who: SA or SA2 with the ops env; PGs never run it on the host)
1. Get the owner's newest Shopee `mass_update_basic_info_*.xlsx`, `mass_update_sales_info_*.xlsx` and `mass_update_media_info_*.xlsx` into one folder (`<exports>`).
2. DRY RUN (default, sends nothing, no lock):
   `node --env-file=<ops env> scripts/deploy/catalog-sync.mjs --app mall --tree <mall checkout at origin/main> --exports <exports> --out <out>`
   Read the one summary line and `<out>/diff.json` (counts, price changes, DB rows absent from the build = report only, never touched). Approve or reject the diff.
3. APPLY the approved diff: same command plus `--apply --expect-diff <sha256 of <out>/diff.json>`. It takes the shared lock, copies ONLY `shopee-products.json`, imports the changed rows, reads 3 samples back (no purge if that fails), purges the changed product pages and the pages that list products, releases the lock.
4. SAME DAY, MANDATORY (decision A, SA2 review of mall #2768): put the synced file into the repo. Copy `<out>/shopee-products.json` over `data/shopee-products.json` in a branch off origin/main and open a normal data PR (SA or a PG; title "catalog sync <date>"). That PR must be merged BEFORE the next mall deploy.
   Why: the sync changes the database only. A later deploy whose import plan is FULL (importer, `src/db`, `src/data`, a migration changed, or the plan is missing or stale) re-imports every row from the repo copy and would silently undo the sync; an incremental deploy does the same for any synced row it touches.
   Check before any deploy: `git diff --stat origin/main -- data/shopee-products.json` against the last sync's file must be empty, i.e. the data PR is merged.
5. Prune: DB rows the build omits are listed in the dry run, never deleted. Setting `listed=0` for the owner-confirmed drop list waits for MSS-02 (`listed` column).

## What it cannot change
- iOPEN prices: they live in `src/data/iopenmallMapping.json`, which is bundled into the build (`src/lib/iopenmall.ts` imports it). Changing them needs a normal data PR and a deploy. The dry run prints no iOPEN change; do not expect one.
- Anything that is code, images on disk, or the YouTube playlist products' mapping.

## Exit codes
2 kit files differ from SHA256SUMS or env missing; 3 deploy lock held; 4 live dump failed; 5 build/diff failed; 6 diff differs from `--expect-diff`; 7 data copy failed; 8 import failed; 9 verify failed (purge NOT run); 10 purge failed (data is imported; purge the pages by hand); 64 usage.
