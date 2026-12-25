# ops-kit

Deploy and watchdog scripts shared by two production Next.js sites, **mall** ([mall.j172.tw](https://mall.j172.tw), a tokusatsu data site) and **health** ([health.j172.tw](https://health.j172.tw)). Both run under PM2 on one shared cPanel host, where nothing can run as root and both sites share the same host account.

The kit is extracted from the sites' own repositories so both deploy the same way. The site repositories stay private; this one holds only the generic parts and **no host names, ports, paths, URLs or secrets**. Each site supplies those through its own manifest and environment.

## What's inside

| Path | What it does |
|---|---|
| `scripts/deploy/remote-release.sh` | One-SSH atomic release: upload an archive, verify its sha256, extract to `releases/<sha>/`, link shared files, install, migrate, boot-test on a spare port, switch `current` atomically, restart PM2, health-check, roll back on failure, prune old releases. |
| `scripts/deploy/migrate-to-releases.sh` | One-time conversion of a legacy single-directory app into the `releases/` + `current` + `shared/` layout (`plan`, `backup`, `prepare`, …). |
| `scripts/lib/deployLock.cjs` | Global deploy lock (atomic create, 60-minute stale takeover, owner-only release), so two sites never deploy at the same time. |
| `scripts/deploy/pc-deploy.mjs`, `scripts/lib/pcDeploy.mjs`, `scripts/deploy/apps/<app>.json` | PC-side deploy client for both sites (`--app mall|health`; v2.4: health runs its own release-review before any host write, `--urgent` passes the owner exception, `--skip-review` for a break-glass rerun): local build, rsync `--link-dest` = live release (only changed files), shared `~/.deploy-lock`, `remote-release.sh` over SSH, verify, purge; every step has a timeout and stall check. Settings from the environment and the checkout's release config only. `--dry` changes nothing on the host. |
| `scripts/ops/app-watchdog.sh` | Config-driven app watchdog, one cron line per app; touches only its own PM2 home and its own app. |
| `scripts/ops/mall-watchdog-v5.sh` | mall's cron watchdog: planned restarts before the host kills long-lived daemons, avoiding peak hours. |
| `scripts/mall-watchdog.mjs`, `scripts/lib/watchdogDecision.cjs`, `scripts/lib/watchdogConfig.cjs` | Watchdog split into collect → pure decision function → act, so the rules are unit-tested. |
| `scripts/lib/check-watchdog-cron.sh` | Post-deploy check that the watchdog cron entry still exists. |
| `docs/OPS-DEPLOY-CONTRACT.md` | The contract every site must meet: manifest fields, host layout, exit codes, lock rules, flow order. |
| `scripts/ops/ticket-lint.mjs`, `scripts/ops/queue-ticket.mjs`, `scripts/lib/ticketLint.mjs` | Ticket linter and queue helper for agent lanes: checks a ticket against per-repo rules (config JSON) before it is queued, using the applier's own parser. See [docs/TICKET-LINT.md](docs/TICKET-LINT.md). |
| `docs/SOURCE-FETCHING.md` | How our data fetchers treat sources that have no RSS feed. |
| `scripts/ops/threads-token-exchange.mjs` | Changes a short-lived Threads token into a 60-day one and refreshes it. The secrets file and key prefix of each app come from a config kept outside the repository; prints which account a token belongs to before storing and will not overwrite another account's token unless `--account` names the new one and `--replace` is given. Each rewrite leaves a `.bak-<time>` copy that still holds the old secrets: delete them when not needed. Usage in the file's header. |
| `tests/` | `node:test` suites for the scripts above. |
| `scripts/ops/version-check.mjs`, `versions.json` | Cross-repo drift check for the shared package versions (Q2198): `node scripts/ops/version-check.mjs --repo mall=<path> --repo health=<path> --repo index=<path> [--warn]`; reads `origin/main` package.json and lockfile from git only; exit 1 on drift. |
| `SHA256SUMS` | Checksums of the release-critical files; the sites verify them before using the kit. |

## Host layout

```
~/<site>/
  incoming/            uploaded archive + .sha256 + release script
  releases/<sha>/      one directory per release
  current -> releases/<sha>
  shared/{env,uploads,logs,state}
  status.json          {site, sha, result, note, at}
  .release.lock
```

## Usage

```bash
# from CI or a workstation
SITE=mall SHA=<git-sha> SSH_TARGET=user@host KEY_FILE=~/.ssh/key \
  scripts/deploy/remote-release.sh client build.tar.gz
```

Remote exit codes: 2 archive missing, 3 lock held, 4 sha256 mismatch, 5 migration failed, 6 boot test failed, 7 post-switch check failed (rolled back), 8 npm install failed, 64 usage. The full contract is in [docs/OPS-DEPLOY-CONTRACT.md](docs/OPS-DEPLOY-CONTRACT.md).

## Tests

The tests use Node's built-in runner and need Node 22+ and `tsx`:

```bash
node --test --import tsx tests/*.test.ts
```

## Design rules

- Never `pm2 resurrect` or `pm2 save` from a watchdog: the PM2 dump would be shared with the other site.
- Each site uses its own `PM2_HOME`; one site's tools never touch the other site's processes.
- Secrets are read from the environment only and never written to files or logs.
- A rollback can never skip the lock.

## How it was built

This kit, like the two sites, is maintained by a team of AI coding agents (Claude, Gemini, Grok) under one human owner, with every change reviewed through pull requests. The write-up is at [j172.tw](https://j172.tw/en/).

## License

[MIT](LICENSE)
