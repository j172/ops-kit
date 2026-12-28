# Shared build tree and lock

A working tree whose `node_modules` is a link cannot run a production build, and two builds at once exhaust a workstation. `shared-build.mjs` builds one commit at a time, for every repository on the machine, in a build tree of its own per repository.

```bash
node scripts/build/shared-build.mjs --repo <any working tree of the repo> --sha <commit> \
  --holder <name> --wait 30 --install "npm ci" \
  --run "npm run build" --run "<size check>"
node scripts/build/shared-build.mjs --status
```

- `--sha` defaults to `HEAD`. The commit must exist in that repository already (committed or fetched); it does not have to be pushed. Uncommitted edits are not built.
- The build tree is `~/shared-build/<repository>` (`SHARED_BUILD_ROOT` moves the root, `--tree` names one). The tool only uses a tree it made itself, never a lane's checkout, and refuses one with edited tracked files. Tracked files the build rewrites are put back afterwards.
- Dependencies are installed in the build tree only when `package.json` or `package-lock.json` differ from the last install, and only with `--install`; without it such a commit is refused. A linked `node_modules` is refused.
- Untracked files a build needs (local settings) are placed in the build tree once by whoever owns them; they are ignored by git and stay.
- The lock is `~/.build-lock` (`BUILD_LOCK_FILE` overrides): holder, repository, commit, process ids, start, limit. `--wait <minutes>` polls while it is busy.
- `--limit <minutes>` (default 30) covers install and commands together; at the limit the tool stops its own process tree.
- The lock is freed when the holder is gone: neither the tool nor the command it started is alive, the machine restarted, or the limit passed more than 10 minutes ago.
- Under 10 GB free on the build tree's drive nothing is run.
- The last line says what was built: `shared-build: OK repo=<name> sha=<40 hex> seconds=<n>` (or `FAILED` / `TIMEOUT`).

A caller whose own command timeout is shorter than `--wait` plus `--limit` runs the tool in the background. If the tool is killed anyway, the next run puts back the tracked files its build had rewritten.

Exit codes: 0 built, 1 install or command failed, 2 usage or an unusable tree, 3 busy, 4 low disk, 5 over the limit.

The lock covers builds started through this tool and the builds of `pc-deploy.mjs` (its build commands and its Linux dependency install). `pc-deploy.mjs` waits 30 minutes for a busy lock (`--build-wait <minutes>`), then stops with exit 3 before that step. A build run by hand does not take it.
