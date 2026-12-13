# Shared deploy contract (mall x health)

Source: `.scratch/ops-kit/issues/01-contract-doc-and-test.md`, spec Q1813, amendment Q1814. Written from the live scripts on origin/main (`scripts/deploy/remote-release.sh`, `scripts/deploy/migrate-to-releases.sh`, `scripts/lib/deployLock.cjs`, `scripts/deploy-remote.sh`, `ecosystem.config.cjs`, `scripts/ops/app-watchdog.sh`), not from memory. Existing, different scope: `docs/OPS-SHARED-CONTRACT.md` (watchdog conf, Telegram notify, process isolation); this file covers the release/deploy contract only. Enforced by `tests/deployContract.test.ts`. No deploy behaviour changes in this ticket.

## 1. Per-site manifest (`scripts/deploy/site-manifest.<site>.json`)
Required fields (the kit holds no literal port, path, URL or env name; each site supplies them):

| field | rule the test checks |
|---|---|
| `kit_api` | integer >= 1 |
| `site` | `mall` or `health`; equals the file-name suffix |
| `app_name` | non-empty; equals an app `name` in the ecosystem file |
| `port` | integer 1024-65535; the ecosystem app serves this port |
| `health_path` | starts with `/` |
| `pm2_home` | contains the site name (own daemon, never the shared default `~/.pm2`) |
| `ecosystem_file` | exists in the repo; every app `cwd` resolves inside the release dir (property, not a literal) |
| `shared_links_file` | exists; entries are `name:target` pairs |
| `keep_releases` | integer >= 2 (current + previous) |
| `migrate_cmd` | non-empty (expand-only migrations) |
| `env_block_names` | every name is an env knob read by `remote-release.sh` |

## 2. Layout on the host (`BASE_DIR`, default `~/<site>`)
`incoming/` (uploaded archive + `.sha256` + the release script), `releases/<sha>/`, `current -> releases/<sha>`, `shared/{env,uploads,logs,state}`, `status.json`, `.release.lock`, `boot.pid`. Shared entries are symlinked into every release; targets ending `.json`/`.sha256` are files, never directories.

## 3. Release script contract (`remote-release.sh client|remote|check-status`)
- Required env: `SITE`, `SHA`; client also `SSH_TARGET`, `KEY_FILE`. Optional knobs (with defaults) are listed in the script header and in `env_block_names`.
- Exit codes (remote): 2 archive missing, 3 lock held, 4 sha256 mismatch, 5 migration failed, 6 boot test failed, 7 post-switch check failed (rolled back), 8 npm install failed/timed out, 64 usage. Client rsync retries only 12/30/35/255; the remote script is never retried.
- `status.json`: `{site, sha, result, note, at}`; `check-status` passes only when `sha` equals this release and `result` is `ok`.
- Flow order: verify -> extract -> link shared -> deps -> migrate -> boot test on spare port (`PORT+90`) -> atomic switch -> pm2 delete+start -> cwd/uptime/health check -> rollback to previous on failure -> post-switch command (never rolls back) -> prune.
- Lock/watchdog paths: per-site `BASE_DIR/.release.lock` (flock); global `~/.deploy-lock` (`deployLock.cjs`, env `DEPLOY_LOCK_FILE`; acquire exit 3 when held, stale after 60 min); watchdog state under `WATCHDOG_STATE_DIR`, pm2 recovery lock `$PM2_HOME/recovery.lock`.
- Purge and notify: Cloudflare purge and smoke run in the deploy workflow after the switch; notify via `scripts/ops/notify/telegram.cjs <event> <key> <title> <message>` (exit 0 always, token only from env).

## 4. Q1814 rules checked against the live scripts
| rule | status | evidence |
|---|---|---|
| 3 one global lock, whole deploy + rollback, hard timeout, rollback never bypasses | **gap (partial)** | `remote-release.sh:127` holds a per-site `flock -n 9` on `.release.lock` for the whole `remote()` incl. rollback (satisfied for rollback), but it is per site, not global, non-blocking, has no overall timeout, and fd 9 is not closed for children (`:113` npm, `:182` boot server, `:106` pm2 start inherit it; needs `9>&-`). The global lock exists only in `deploy-remote.sh:11` / `deploy.yml:230` via `deployLock.cjs` (file `wx` create, 60 min stale takeover, not flock). |
| 4a `current` swap via temp link + `mv -T` | **already satisfied** | `remote-release.sh:100` `ln -sfn releases/<sha> current.new && mv -T current.new current` (fixed temp name, not `$$`; harmless under the lock). Never `ln -sfn` onto `current` itself. |
| 4b `kit/<sha>/` temp dir, hash verify, `chmod -R a-w`, `mv -T` | **gap** | no `kit/` dir exists yet (ticket 02+). |
| 5 pm2 order: new release health-checked before reload, previous kept, serial two-site restart with health gate | **partly satisfied** | boot test of the new release on the spare port (`:179-186`) precedes the switch; switch -> restart -> cwd/uptime/health -> rollback to `prev` (`:188-198`). Previous kept by `KEEP` (prune fix: PR #2367). Serial two-site restart with a gate between is not in this script (each site runs its own): gap for ticket 02. |

## 5. Differences mall vs health (site-specific or bug)
Health's scripts are in the health repo and were not read here (no cross-repo access in this ticket); HSA lists each difference as `site-specific` or `bug` in the health PR that adds `site-manifest.health.json`. Known mall-side items: `SPARE_ENV` default lists mall's `MALL_*` publish flags (site-specific; health passes its own list); `SHARED_LINKS` default and `mall-shared-links.txt` (site-specific); `pm2 delete`+`start` instead of reload (shared behaviour, deliberate: pm_cwd must follow the new release).

### 5a. Health-side findings recorded as contract rules (HSA, ops-kit 01B)
Health's manifest is carried in-repo as a byte copy of `C:\Users\j1720\health-wt\handoff\site-manifest.health.json` at `scripts/deploy/site-manifest.health.json` (so the contract test runs both manifests here; health may also run it with `SITE_MANIFESTS=<path>`). It is mall-shaped plus `shared_links` (inline string instead of a file), `root_links`, `keep_top`, `spare_port`, `spare_env`, `path_prefix`, `post_switch_cmd`; a manifest carries `shared_links_file` or `shared_links`, and `env_block_names` is optional. The ecosystem checks run only where the ecosystem file exists (the site's own repo).
- **(a) cwd:** `cwd_ok` needs `pm_cwd == readlink -f current`, so an ecosystem must set `cwd: __dirname`; an explicit `current` path fails.
- **(b) releases/:** may hold only legacy dirs and sha dirs. Junk or failed dirs outrank the rollback target under mtime-based prune (the prune fix is PR #2367; `remote-release.sh` is not touched here).
- **(c) release job:** needs the legacy build env, and tar excludes must be anchored (`./node_modules`) so `.next3/node_modules` is not dropped.
- **(d) root links** needed by host cron/watchdog scripts: `ecosystem.config.cjs`, `scripts`, `.next3`, the env file, `logs` (names only; the env file is never opened). The test checks the names are present and are `link:target` pairs.
- **(e) spare boot:** a spare boot is a full production boot, so `spare_env` must force off every publisher AND the MQTT worker; `spare_port` equals `port + 90`. The test checks every publisher-style flag in `spare_env` is `0` or empty and, for health, `TDX_MQTT_ENABLED=0`.
- **Lock facts:** both sites use the same per-site `flock -n` on `<app>/.release.lock` (fd 9, no timeout). Health additionally has a home-level `~/.deploy-lock` that is only READ by its pre-emptive restart cron. No global two-site lock is used.

## 6. Decided (Q1814 items 1 and 2; owner 2026-12-13, Q1820)

**Item 1 - SSH key blast radius: option (b), the host verifies the shipped script against a hash stored on the host.** No forced command and no `authorized_keys` change.
- The CI job ships the pinned kit script into the release artifact (no live fetch from GitHub on the host, no GitHub credential on the host).
- The hash for that script lives ON THE HOST (`shared/state/kit-pin.sha256`, written by a human-run step, never by CI), and the release entrypoint on the host recomputes the sha256 of the shipped script and refuses to run it on a mismatch (exit non-zero, no switch, no prune).
- Consequence: a stolen CI key can upload files but cannot get unreviewed code run, because the hash on the host decides. Changing the stored hash is an owner-visible host action (SA2/HSA window, the owner's own words).
- Stop condition (added): the CI key can run anything that is not the host-verified script.

**Item 2 - a pin bump is a trust decision.**
- A bump of `.ops-kit-pin` is its own PR (never combined with other changes, never both sites in one PR), with a compare link (old SHA..new SHA of ops-kit) in the body and a required human read of the kit diff.
- CI checks that the pinned SHA is an ancestor of ops-kit `main` (`git merge-base --is-ancestor <pin> origin/main`) and that the script sha256 matches the pin.
- A CODEOWNERS or path check makes any change to the pin file need an explicit approval (SA/SA2).
- ops-kit itself: branch protection and tag protection on, force push and deletion blocked, signed commits if the owner can sign (items 6-7 of the amendment).

Still open: nothing for items 1 and 2. Ticket 02 (repo creation, deploy keys) needs the owner's own sentence in SA2's window.
