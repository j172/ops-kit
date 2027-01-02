# One reader for the figures of all sites

Read only: Search Console, GA4, Clarity and Bing Webmaster through their official APIs. Totals only: no visitor, recording or IP is stored, and addresses lose their query string. Model: health's `scripts/audit/analytics-read.mjs`.

```
node --env-file=<the role's file> scripts/analytics/read.mjs <mall|health|blog|j172> [--date=YYYY-MM-DD]
node --env-file=<the role's file> scripts/analytics/read.mjs <site> --week [--to=YYYY-MM-DD]
node scripts/analytics/weekly.mjs --to=YYYY-MM-DD
```

- Daily file: `~/mall-wt/_scratch/analytics/<site>/<date>.json`, default date three days ago (Taipei). Week file: `week-<to>.json` (seven days and the seven before). Page: `week-<to>.md` for all sites, built from the week files, with no key.
- A source that gives nothing says `not read: <reason>`; it is never written as 0. An empty answer counts as not read. When nothing at all was read, the exit code is 1.
- A 403 or 429 stops that host for the rest of the run; it is not remembered between runs, so do not rerun the same day.
- Clarity has no date choice: a daily file holds the 24 hours before the read, a week file the last 3 days, at most 2 calls each (10 a day per project). A run for a past date does not call it.
- The variable names for health, blog and j172, and the key-file and site names of mall, are not confirmed: the role that owns the env file checks them before the first run.
- Keys (Q3255): each role runs with the file it already may use (SA2: mall, blog, j172; HSA: health). `scripts/analytics/apps/<site>.json` holds the NAMES of the variables; a GA4 property id may be written there as `ga4_property_id`. This repository is public: never a key, token or account address.
- The run stops when its files differ from `SHA256SUMS` (`--allow-unpinned` for a trial).
- Days are each provider's own days (Search Console: Pacific time; GA4: the property's time zone).
- Not here: scheduling the daily run and switching off the old readers (after two weeks of equal figures).
