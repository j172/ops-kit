#!/usr/bin/env bash
# Shared one-SSH release script for mall and health (Q1745-Q1748, ticket 6).
#
#   remote-release.sh client  <archive.tar.gz>   # CI / PC side: one ControlMaster, upload, run `remote`, read status.json
#   remote-release.sh remote  <archive.tar.gz>   # host side: verify, extract, switch, restart, health, rollback
#   remote-release.sh check-status <file>        # exit 0 only for an ok status.json written by THIS $SHA
#
# Layout on the host (BASE_DIR, default ~/$SITE):
#   releases/<sha>/  current -> releases/<sha>  shared/{env,uploads,logs,state}  status.json
# Every knob is an env var so both sites use the same file. Expand-only migrations: MIGRATE_CMD must never drop or rename.
set -euo pipefail

MODE="${1:-}"; ARCHIVE="${2:-}"
SITE="${SITE:?SITE required (mall|health)}"
SHA="${SHA:?SHA required}"
APP_NAME="${APP_NAME:-$SITE}"
PORT="${PORT:-3300}"
SPARE_PORT="${SPARE_PORT:-$((PORT + 90))}"
HEALTH_PATH="${HEALTH_PATH:-/api/health}"
KEEP="${KEEP_RELEASES:-3}"
MIGRATE_CMD="${MIGRATE_CMD:-node src/db/migrate.js}"
START_CMD="${START_CMD:-node node_modules/next/dist/bin/next start -p}"
# name:target pairs, relative to a release dir and shared/ (symlinked into every release)
# Entries whose target ends in .json or .sha256 are FILES (state files): never created as directories.
# Mall list: scripts/deploy/mall-shared-links.txt (checked against deploy.yml EXCL by check-mall-shared-links.mjs).
SHARED_LINKS="${SHARED_LINKS:-.env:env public/uploads:uploads logs:logs .state:state}"
# Optional command run in the live release after status ok (imports etc.). Its failure never rolls back.
POST_SWITCH_CMD="${POST_SWITCH_CMD:-}"
SSH_PORT="${SSH_PORT:-22}"
# Test knobs (defaults are the production values).
HEALTH_TRIES="${HEALTH_TRIES:-45}"; HEALTH_SLEEP="${HEALTH_SLEEP:-2}"; SETTLE_SLEEP="${SETTLE_SLEEP:-3}"
NPM_WAIT="${NPM_WAIT:-900}"; NPM_POLL="${NPM_POLL:-5}"
# Every pm2 call must hit this site's daemon (mall = ~/.pm2-mall), never the shared default home.
export PM2_HOME="${PM2_HOME:-$HOME/.pm2-$SITE}"
# Non-interactive ssh has an old default node: PATH_PREFIX (e.g. $HOME/.nvm/versions/node/v22.23.4/bin) goes first on the host.
[ -z "${PATH_PREFIX:-}" ] || export PATH="$PATH_PREFIX:$PATH"
# The boot-test instance must never publish: default = mall list; health passes its own list via SPARE_ENV.
SPARE_ENV="${SPARE_ENV:-SOCIAL_DRY_RUN=1 MALL_TG_PUBLIC_ENABLED=0 MALL_FB_ENABLED=0 MALL_IG_ENABLED=0 MALL_THREADS_ENABLED=0 MALL_DISCORD_ENABLED=0 MALL_LINE_DIGEST_ENABLED=0}"

log() { printf '[release:%s] %s\n' "$MODE" "$*"; }

# Passes only for a status.json written by THIS release (sha == $SHA) with result ok; stale files from older releases are ignored.
check_status() {
  grep -q "\"sha\":\"$SHA\"" "$1" && grep -q '"result": *"ok"' "$1"
}

# ---------------------------------------------------------------- client
client() {
  : "${SSH_TARGET:?SSH_TARGET (user@host) required}"; : "${KEY_FILE:?KEY_FILE required}"
  local ctl; ctl="$(mktemp -u "${TMPDIR:-/tmp}/rel-ssh-XXXXXX")"
  local ssh_opts=(-i "$KEY_FILE" -p "$SSH_PORT" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20
    -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ControlMaster=auto -o ControlPath="$ctl" -o ControlPersist=120)
  trap 'ssh "${ssh_opts[@]}" -O exit "$SSH_TARGET" >/dev/null 2>&1 || true' EXIT
  local base="${BASE_DIR_REMOTE:-$SITE}" name="$SITE-$SHA.tar.gz"
  sha256sum "$ARCHIVE" | cut -d' ' -f1 > "$ARCHIVE.sha256"
  log "upload $name (single archive + sha256)"
  # connection-level failures only: ssh 255, rsync 12/30/35. Never retry the remote script itself.
  local n=0 rc=0
  until rsync -e "ssh ${ssh_opts[*]}" --partial --append-verify --timeout=60 "$ARCHIVE" "$ARCHIVE.sha256" "$(readlink -f "$0")" "$SSH_TARGET:$base/incoming/"; do
    rc=$?; n=$((n + 1))
    case "$rc" in 12|30|35|255) ;; *) log "rsync failed rc=$rc (not retryable)"; exit "$rc";; esac
    [ "$n" -ge 3 ] && { log "rsync failed after $n tries"; exit "$rc"; }
    sleep $((n * 10))
  done
  log "run remote script once"
  # Not retried: it is not idempotent against a half-done switch; status.json says what happened.
  # Old status.json is removed first so a stale file can never be read as this release's result.
  # generic forward of optional per-site knobs (only the ones set on the client side), shell-quoted
  local fwd="" v; for v in MIGRATE_CMD KEEP_RELEASES PATH_PREFIX SPARE_ENV START_CMD HEALTH_TRIES NPM_WAIT DIST_DIR DEPS_SHIPPED DEPS_SMOKE SMOKE_SCRIPT SHIPPED_SYNC; do [ -n "${!v+x}" ] && fwd+=" $v=$(printf %q "${!v}")"; done
  ssh "${ssh_opts[@]}" "$SSH_TARGET" "cd $base && rm -f status.json && SITE=$SITE SHA=$SHA APP_NAME=$APP_NAME PORT=$PORT HEALTH_PATH=$HEALTH_PATH SHARED_LINKS=$(printf %q "$SHARED_LINKS") POST_SWITCH_CMD=$(printf %q "$POST_SWITCH_CMD")$fwd bash incoming/remote-release.sh remote incoming/$name" || true
  local st; st="$(mktemp "${TMPDIR:-/tmp}/release-status-XXXXXX")"
  ssh "${ssh_opts[@]}" "$SSH_TARGET" "cat $base/status.json" | tee "$st"
  check_status "$st"
}

# ---------------------------------------------------------------- prune (ticket releases-pipeline/01)
# shared/state/release-order: one sha per line, append-only, written only after a release switched OK (a failed or rolled-back release never enters it).
# Keep set = the newest KEEP listed releases that still exist (current is the newest, so current + previous always survive regardless of mtime)
# + any dir named legacy (only the owner deletes legacy). Everything else under releases/ goes only if it is a listed old release, or an UNLISTED
# dir older than 1 day (junk or a failed release); an unlisted dir younger than 1 day may be a release in flight and is kept.
record_switch() { # record_switch <prev> <sha>: run in BASE after status ok
  local f=shared/state/release-order; mkdir -p shared/state
  [ -z "$1" ] || [ "$1" = "$2" ] || grep -qx "$1" "$f" 2>/dev/null || echo "$1" >> "$f"
  grep -qx "$2" "$f" 2>/dev/null || echo "$2" >> "$f"
  date +%s > "releases/$2/.switched-at" 2>/dev/null || true
}
prune_releases() { # run in BASE
  local f=shared/state/release-order cur d name; cur="$(readlink -f current 2>/dev/null || true)"
  local listed; listed="$( { if [ -f "$f" ]; then cat "$f"; fi; } 2>/dev/null | awk 'NF && !seen[$0]++ {a[++n]=$0} END{for(i=n;i>=1;i--) print a[i]}' || true)"
  local kept; kept="$(printf '%s\n' "$listed" | while read -r name; do [ -n "$name" ] && [ -d "releases/$name" ] && echo "$name"; done | head -n "$KEEP" || true)"
  for d in releases/*/; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    [ "$(readlink -f "$d")" = "$cur" ] && continue
    [ "$name" = legacy ] && continue
    printf '%s\n' "$kept" | grep -qx "$name" && continue
    if printf '%s\n' "$listed" | grep -qx "$name" || [ -f "${d}.switched-at" ]; then rm -rf "$d"; continue; fi
    # unlisted and no marker: junk or a failed release. Only when older than 1 day (a fresh one may be a release in flight).
    [ -n "$(find "${d%/}" -maxdepth 0 -mmin +1440 2>/dev/null)" ] && rm -rf "$d"
  done
  return 0
}

# ---------------------------------------------------------------- remote
STATUS_WRITTEN=0
status() { # status <result> <note>; remembers that this run already wrote its verdict
  printf '{"site":"%s","sha":"%s","result":"%s","note":"%s","at":"%s"}\n' "$SITE" "$SHA" "$1" "$2" "$(date -u +%FT%TZ)" > status.json.tmp
  mv -T status.json.tmp status.json; STATUS_WRITTEN=1
}

health() { # health <port> -> 0 when 2xx within ~30 s
  local i; for i in $(seq 1 "$HEALTH_TRIES"); do
    curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:$1$HEALTH_PATH" && return 0; sleep "$HEALTH_SLEEP"
  done; return 1
}

uptime_ok() { # PM2 shows the app online and restarted within the last 120 s (HTTP 200 alone is not proof of a restart)
  pm2 jlist 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const p=JSON.parse(s).find(a=>a.name===process.argv[1]);process.exit(p&&p.pm2_env.status==='online'&&Date.now()-p.pm2_env.pm_uptime<120000?0:1)}catch{process.exit(1)}})" "$APP_NAME"
}

cwd_ok() { # PM2's pm_cwd must be the real path of current (startOrRestart would keep the OLD cwd; restart_app deletes first)
  local want; want="$(readlink -f current)"
  pm2 jlist 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const p=JSON.parse(s).find(a=>a.name===process.argv[1]);process.exit(p&&p.pm2_env.pm_cwd===process.argv[2]?0:1)}catch{process.exit(1)}})" "$APP_NAME" "$want"
}

is_file_target() { case "$1" in *.json|*.sha256) return 0;; esac; return 1; }

# A shared directory outlives releases, so a shipped file already there is never updated by a deploy (health public/data: old card
# images stayed live). Refresh it from the release, but only where nothing wrote to it at run time: the shared copy must still equal
# what the PREVIOUS release shipped, or what an earlier sync recorded for it in <shared dir>.shipped.sha256 (outside the served
# directory). Anything else is kept and reported.  sync_shipped <new dir> <previous dir> <shared dir>
sync_shipped() {
  local new="$1" old="$2" dst="$3" f have want rec copied=0 kept=0 failed=0
  local man="$dst.shipped.sha256" next="$dst.shipped.sha256.tmp"
  : >"$next" || return 1
  while IFS= read -r f; do
    want="$(sha256sum <"$new/$f" | cut -c1-64)"
    rec=""; [ -f "$man" ] && rec="$(awk -v f="$f" 'substr($0,67)==f {print $1; exit}' "$man")"
    if [ -e "$dst/$f" ]; then
      have="$(sha256sum <"$dst/$f" | cut -c1-64)"
      if [ "$have" = "$want" ]; then printf '%s  %s\n' "$want" "$f" >>"$next"; continue; fi
      if [ "$have" != "$rec" ] && ! { [ -f "$old/$f" ] && cmp -s "$old/$f" "$dst/$f"; }; then
        log "shipped-sync kept (not a version a release wrote): $f"; kept=$((kept+1))
        [ -z "$rec" ] || printf '%s  %s\n' "$rec" "$f" >>"$next"
        continue
      fi
    fi
    if mkdir -p "$(dirname "$dst/$f")" && cp "$new/$f" "$dst/$f.shipped-tmp" && mv -f "$dst/$f.shipped-tmp" "$dst/$f"; then
      copied=$((copied+1)); printf '%s  %s\n' "$want" "$f" >>"$next"
    else
      log "shipped-sync could not write: $f"; failed=$((failed+1)); rm -f "$dst/$f.shipped-tmp"
      [ -z "$rec" ] || printf '%s  %s\n' "$rec" "$f" >>"$next"
    fi
  done < <(cd "$new" && find . -type f | sed 's|^\./||')
  mv -f "$next" "$man"
  log "shipped-sync: $copied refreshed, $kept kept, $failed failed"
}
switch_to() { ln -sfn "releases/$1" current.new && mv -T current.new current; }

restart_app() {
  # ecosystem lives in the release; cwd is the real release path, not the symlink.
  # Delete + start THIS app only (never touches other apps in the PM2 home) so pm_cwd follows the new release.
  pm2 delete "$APP_NAME" >/dev/null 2>&1 || true
  ( cd "$(readlink -f current)" && pm2 start ecosystem.config.cjs --only "$APP_NAME" --update-env ) >/dev/null
  pm2 save >/dev/null 2>&1 || true
}

install_deps() { # no npm ci on the host (OOM, exit 137): npm install --maxsockets=1 in the background, polled via a status file
  local rel="$1" base="$2" deadline=$((SECONDS + NPM_WAIT)) rc
  rm -f "$rel/.npm-install-status"
  ( cd "$rel" && nohup bash -c 'npm install --omit=dev --maxsockets=1 --no-audit --no-fund; echo $? > .npm-install-status' >"$base/shared/logs/npm-$SHA.log" 2>&1 </dev/null & )
  while [ ! -s "$rel/.npm-install-status" ]; do
    [ "$SECONDS" -ge "$deadline" ] && { status failed "npm install timed out; current untouched"; exit 8; }
    sleep "$NPM_POLL"
  done
  rc="$(cat "$rel/.npm-install-status")"
  [ "$rc" = 0 ] || { status failed "npm install rc=$rc; current untouched"; exit 8; }
}

# Old chunks must stay servable after the switch (edge-cached HTML and open tabs reference them): hardlink the previous release's <build folder>/static
# files into this one, never over a file of this release. The build folder is DIST_DIR from the site's config; without it, .next/static as before (by
# file date). With it, the age of a file counts
# from the day it was REPLACED, not built: the previous release's own files are always carried; those it had itself only inherited are left out once
# that was more than 3 days ago. Each release lists what it inherited, with that time, in .inherited-static (hard links share their time stamp, so
# mtime cannot say it). Only missing files are added and nothing is deleted. Never fails the release.
carry_old_static() { # <previous release dir> <new release dir>
  local dist="${DIST_DIR:-}" old new f since now="${NOW:-$(date +%s)}" carried=0 tooold=0 failed=0
  if [ -z "$dist" ]; then
    # a site without the setting (mall) releases exactly as before
    log "old static files: DIST_DIR not set, .next/static as before"
    if [ -d "$1/.next/static" ]; then
      mkdir -p "$2/.next/static"; cp -aln "$1/.next/static/." "$2/.next/static/" 2>/dev/null || true
      find "$2/.next/static" -type f -mtime +3 -delete 2>/dev/null || true
    fi
    return 0
  fi
  old="$1/$dist/static"; new="$2/$dist/static"
  [ -d "$old" ] || { log "old static files: no $old, none carried over"; return 0; }
  local -A inherited=()
  if [ -f "$1/.inherited-static" ]; then
    while IFS=' ' read -r since f; do [[ -n "$f" && "$since" =~ ^[0-9]+$ ]] && inherited["$f"]="$since"; done <"$1/.inherited-static" || true
  fi
  while IFS= read -r -d '' f; do
    since="${inherited["$f"]:-$now}"
    [ -e "$new/$f" ] && continue
    if [ $((now - since)) -gt $((3 * 86400)) ]; then tooold=$((tooold + 1)); continue; fi
    if mkdir -p "$new/${f%/*}" && ln "$old/$f" "$new/$f"; then carried=$((carried + 1)); printf '%s %s\n' "$since" "$f" >>"$2/.inherited-static"; else failed=$((failed + 1)); fi
  done < <(cd "$old" && find . -type f -print0)
  log "old static files: $dist/static, $carried carried, $tooold too old, $failed failed"
}

remote() {
  [ -f "$ARCHIVE" ] || [ -d "$ARCHIVE" ] || { echo "archive or pre-synced tree missing: $ARCHIVE" >&2; exit 2; }
  cd "$(dirname "$(readlink -f "$0")")/.."   # BASE_DIR (incoming/ is one level below)
  local base="$PWD"; mkdir -p releases shared shared/logs
  # lock so two releases never overlap
  exec 9>.release.lock; flock -n 9 || { status failed "another release holds the lock"; exit 3; }

  local prev=""; [ -L current ] && prev="$(basename "$(readlink -f current)")"
  # status.json.done marks a final verdict already written (ok / rolled-back / failed after switch); never overwrite it.
  trap 'rc=$?; [ $rc -ne 0 ] && [ ! -e status.json.done ] && [ "$STATUS_WRITTEN" = 0 ] && status failed "aborted rc=$rc before switch" || true' EXIT

  # ARCHIVE is a tarball (small trees) OR a directory the client already rsynced with --link-dest against the live release (mall: ~4 GB of images must not travel as one tarball; only changed files upload).
  if [ -f "$ARCHIVE" ]; then
    log "verify sha256"
    local want have; want="$(cut -d' ' -f1 "$ARCHIVE.sha256")"; have="$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
    [ "$want" = "$have" ] || { status failed "sha256 mismatch"; exit 4; }
  fi

  local rel="releases/$SHA"
  # A release dir of this SHA left by an earlier FAILED run (never switched to) must not be reused: the client has just synced a corrected tree into $ARCHIVE
  # (2026-12-20: a first run shipped dead symlinks, the fixed re-run kept booting the stale dir). It is renamed, never deleted; the keep-N cleanup removes it later.
  if [ -d "$rel" ] && [ -d "$ARCHIVE" ] && [ "$(readlink -f current 2>/dev/null)" != "$(readlink -f "$rel")" ]; then
    mv "$rel" "$rel.failed-$(date +%s)" || { status failed "could not set aside the stale release dir of this SHA; current untouched"; exit 8; }
    log "set aside a stale release dir of this SHA from an earlier failed run"
  fi
  if [ ! -d "$rel" ] && [ -d "$ARCHIVE" ]; then
    mv "$ARCHIVE" "$rel"   # pre-synced tree becomes the release (unchanged files are already hardlinks of the previous release)
  elif [ ! -d "$rel" ]; then
    rm -rf "$rel.tmp"; mkdir "$rel.tmp"; tar -xzf "$ARCHIVE" -C "$rel.tmp"
    # identical files become hardlinks of the previous release (cheap disk, keeps 3 releases small)
    if [ -n "$prev" ] && command -v rsync >/dev/null; then rsync -a --link-dest="$(readlink -f "releases/$prev")/" "$rel.tmp/" "$rel.tmp.linked/" && rm -rf "$rel.tmp" && mv "$rel.tmp.linked" "$rel"; else mv "$rel.tmp" "$rel"; fi
  fi

  # its own shell: nothing that goes wrong in there (disk full, a damaged list) may end the release
  if [ -n "$prev" ] && [ "$prev" != "$SHA" ]; then ( carry_old_static "releases/$prev" "$rel" ) || log "old static files: failed, release goes on"; fi

  log "link shared"
  local pair name tgt
  for pair in $SHARED_LINKS; do
    name="${pair%%:*}"; tgt="${pair##*:}"
    if is_file_target "$tgt"; then mkdir -p "$(dirname "shared/$tgt")"; [ -e "shared/$tgt" ] || : > "shared/$tgt"; else mkdir -p "shared/$tgt" 2>/dev/null || true; fi
    if [ "$name" = ".env" ]; then rm -f "$rel/.env"; [ -f shared/env ] && ln -s "$PWD/shared/env" "$rel/.env"; rmdir shared/env 2>/dev/null || true; continue; fi
    mkdir -p "$(dirname "$rel/$name")"; rm -rf "${rel:?}/$name"; ln -s "$PWD/shared/$tgt" "$rel/$name"
  done

  log "dependencies (install only when lockfile hash changed)"
  local lock new_hash old_hash=""; lock="$rel/package-lock.json"; new_hash="$(sha256sum "$lock" | cut -d' ' -f1)"
  [ -n "$prev" ] && [ -f "releases/$prev/.lockhash" ] && old_hash="$(cat "releases/$prev/.lockhash")"
  if [ "${DEPS_SHIPPED:-0}" = 1 ]; then
    # the PC shipped a Linux production node_modules (no npm on this host)
    [ -d "$rel/node_modules" ] || { status failed "deps shipped but node_modules is missing; current untouched"; exit 8; }
    log "dependencies shipped from the PC (no npm on the host)"
  elif [ "$new_hash" = "$old_hash" ] && [ -d "releases/$prev/node_modules" ]; then
    # guard: a re-run of the same SHA must not nest node_modules/node_modules
    [ -d "$rel/node_modules" ] || cp -al "releases/$prev/node_modules" "$rel/node_modules"
  else
    install_deps "$rel" "$base"
  fi
  echo "$new_hash" > "$rel/.lockhash"

  # However node_modules got here (shipped, reused, installed), it must load under the host Node BEFORE anything is switched.
  if [ "${DEPS_SHIPPED:-0}" = 1 ] || [ -n "${DEPS_SMOKE:-}" ]; then
    ( cd "$rel" && PATH="${PATH_PREFIX:+$PATH_PREFIX:}$PATH" node -e 'for (const m of process.argv.slice(1)) require(m)' $(printf '%s' "${DEPS_SMOKE:-next/package.json}" | tr ',' ' ') ) >"$base/shared/logs/deps-smoke-$SHA.log" 2>&1 \
      || { status failed "node_modules failed the smoke require (see shared/logs/deps-smoke-$SHA.log); current untouched"; exit 8; }
    log "node_modules smoke-checked"
  fi
  # Optional per-app check that does real work (health: renders a card). Skipped when the release does not carry the script.
  if [ -n "${SMOKE_SCRIPT:-}" ] && [ -f "$rel/$SMOKE_SCRIPT" ]; then
    ( cd "$rel" && PATH="${PATH_PREFIX:+$PATH_PREFIX:}$PATH" node "$SMOKE_SCRIPT" ) >"$base/shared/logs/smoke-script-$SHA.log" 2>&1 \
      || { status failed "release smoke script failed (see shared/logs/smoke-script-$SHA.log); current untouched"; exit 8; }
    log "release smoke script ok"
  fi

  log "migrations (expand-only)"
  ( cd "$rel" && $MIGRATE_CMD ) || { status failed "migration failed; current untouched"; exit 5; }

  log "boot test on spare port $SPARE_PORT"
  # the spare instance must never publish: social dry-run and every channel flag off
  # exec in the backgrounded subshell: $! is the server itself (a plain && list recorded the subshell and the server survived the kill)
  ( cd "$rel" && exec env PORT="$SPARE_PORT" NODE_ENV=production $SPARE_ENV $START_CMD "$SPARE_PORT" ) >"$base/shared/logs/boot-$SHA.log" 2>&1 &
  echo $! > "$base/boot.pid"
  local ok=0; health "$SPARE_PORT" && ok=1
  kill "$(cat boot.pid)" 2>/dev/null || true; sleep 2; kill -9 "$(cat boot.pid)" 2>/dev/null || true; rm -f boot.pid
  [ "$ok" = 1 ] || { status failed "boot test failed on spare port; current untouched"; exit 6; }

  # SHIPPED_SYNC="<dir in the release>:<dir under shared/>"; a failure here is reported and never blocks the switch
  if [ -n "${SHIPPED_SYNC:-}" ] && [ -d "$rel/${SHIPPED_SYNC%%:*}" ]; then
    sync_shipped "$rel/${SHIPPED_SYNC%%:*}" "releases/$prev/${SHIPPED_SYNC%%:*}" "shared/${SHIPPED_SYNC##*:}" || log "shipped-sync FAILED (the switch continues)"
  fi

  log "atomic switch"
  switch_to "$SHA"
  restart_app
  sleep "$SETTLE_SLEEP"
  if cwd_ok && uptime_ok && health "$PORT"; then
    status ok "switched from ${prev:-none}"; : > status.json.done
    record_switch "$prev" "$SHA"
  else
    log "cwd/uptime/health check failed: rollback to ${prev:-none}"
    if [ -n "$prev" ]; then switch_to "$prev"; restart_app; status rolled-back "check failed on $SHA; back on $prev"; : > status.json.done; exit 7
    else status failed "check failed on first release"; : > status.json.done; exit 7; fi
  fi
  rm -f "$ARCHIVE" "$ARCHIVE.sha256"

  if [ -n "$POST_SWITCH_CMD" ]; then
    log "post-switch command (failure never rolls back)"
    local prc=0
    ( cd "$(readlink -f current)" && eval "$POST_SWITCH_CMD" ) >"$base/shared/logs/post-switch-$SHA.log" 2>&1 || prc=$?
    [ "$prc" = 0 ] || status ok "ok; post-switch failed rc=$prc"
  fi

  log "prune (keep $KEEP)"
  prune_releases
  rm -f status.json.done
}

case "$MODE" in
  client) client ;;
  remote) remote ;;
  check-status) check_status "${2:?status file}" ;;
  prune) cd "${2:?base dir}" && prune_releases ;;   # test/ops entry: prune a BASE dir with the same rule
  *) echo "usage: SITE=.. SHA=.. $0 client|remote|check-status <file>|prune <base dir>" >&2; exit 64 ;;
esac
