# Static upload (DEPLOY-SHARED-07), first use: Index

```
node scripts/deploy/static-deploy.mjs --app index --from <out folder> --manifest <manifest.tsv> --sha <full sha> --dry-run
node scripts/deploy/static-deploy.mjs --app index --from <out folder> --manifest <manifest.tsv> --sha <full sha>
node scripts/deploy/static-deploy.mjs --app index --rollback [<run id>]
```

- Environment: `SSH_HOST`, `SSH_USER`, `SSH_PORT`, `SSH_KEY_PATH` (or `INDEX_SSH_*`), `SSH_KEY_PASSPHRASE` if the key has one, `RSYNC_BIN`/`SSH_BIN` as for pc-deploy. A relative `SSH_KEY_PATH` needs `PCDEPLOY_KEY_ROOT` (the folder it is relative to). `node` is found by a non-interactive SSH shell there (tried with the dry run of 12-26); else set `host_node` in `apps/index.json`.
- Until the files are in the pinned kit: add `--allow-unpinned` only if the SHA256SUMS check names them.
- The folder must match the manifest exactly (sha256, size, path). A protected name in the build (`blog/`, `s/`, `video/`, `img/`, `.well-known/`, `cgi-bin/`, `api/secrets*`, `.htaccess*`, ...) stops the whole run.
- `--dry-run` writes nothing on the host and takes no lock. It lists new, changed and REFUSED paths.
- A real run: takes `~/.deploy-lock` (never takes it over), uploads only new and changed files to `~/static-deploy/index/incoming/<id>/`, copies every file it will overwrite to `backups/<id>/`, then writes assets, other files, pages and last `index.html`, `sw.js`, `sitemap.xml`; each file beside its target and renamed.
- Way back: `--rollback` without an id returns the web folder to the state before the first run of the newest release (the newest runs with the same `--sha`, so a retry is included). With an id it takes back that run only. New files stay.
- After UNKNOWN the lock stays. The way back of exactly the run that holds it gets through (by its id, or without an id when it is the newest run); any other lock stops it. While that run is still writing on the host, nothing is restored.
- Nothing is ever deleted: old `_next` files, incoming folders and backups stay (clean-up is a later decision).
- Exit codes: 0 ok, 1 failed (the message names the way back), 2 settings or checkout, 3 lock held, 4 quiet time (05:55-06:25, 12:55-13:10 Taipei), 5 built folder incomplete, 9 release cap (docs/RELEASE-CAP.md), 64 usage.
- Not in this version: build, check of the live pages, Cloudflare purge, IndexNow, `.htaccess` repair. A failed run exits non-zero and says whether pages were already written. Without an answer from the host it says UNKNOWN, names the `--rollback` id and leaves the lock in place.
