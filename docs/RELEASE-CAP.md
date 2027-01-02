# Release cap (Q3826)

Checked by `pc-deploy.mjs` and `static-deploy.mjs` after the deploy lock and before anything is sent. Limits are `release_cap` in `scripts/deploy/apps/<app>.json`: releases per Taipei day and minutes between two of one site. A missing block stops.

- Counted: every run that switched the live site, also when it was rolled back or the client lost the answer. Not counted: a run that stopped before the switch, `--dry`, `--local`, `--build-only`, `--rollback`.
- `--urgent-reason "<text>"` (repair of a live fault) passes the cap; the text is logged and that run is not counted. `--urgent` alone does not pass it, and health's own release review still wants `--urgent`: an urgent health repair needs both flags.
- A failed start of the host release or a lost answer is counted, so the 60 minute gap applies to the retry.
- Log: `~/.ops-kit/pc-deploy.log` (or `PCDEPLOY_LOG`). Missing, unreadable or never started = stop. Start it once per PC: add the line `<ISO time> [ops-kit] release-log start`. The count begins there.
- Limit: only releases made by these two clients on this PC are seen, not GitHub Actions or another machine.
- Exit code 9 = stopped by the cap.
