#!/usr/bin/env bash
# One-time conversion of a legacy app dir into releases/legacy + current + shared (Q1745-Q1748, ticket 8).
# Same layout as scripts/deploy/remote-release.sh. Runs ON THE HOST, by SA2 only (health first, then mall).
#
#   migrate-to-releases.sh plan       # print what would happen, change nothing
#   migrate-to-releases.sh backup     # tar of the stateful paths (not node_modules/.next) into BACKUP_DIR
#   migrate-to-releases.sh prepare    # build <app>.rel next to the old dir (hardlinks; old dir and PM2 untouched)
#   migrate-to-releases.sh rehearse   # boot the prepared releases/legacy on a spare port + health check
#   migrate-to-releases.sh cutover    # mv old -> <app>.old, mv <app>.rel -> <app>, PM2 cwd = current; auto-rollback on failure
#   migrate-to-releases.sh rollback   # mv back, PM2 cwd = old dir again, restart, health check
#
# Env: SITE (mall|health) required; APP_DIR (default ~/$SITE); APP_NAME (default $SITE); PORT (default 3300);
#      SPARE_PORT (default PORT+91); HEALTH_PATH (default /api/health); BACKUP_DIR (default ~/backups);
#      SHARED_LINKS (same default as remote-release.sh).
# The old dir is kept as <app>.old for 7 days; this script never deletes it.
set -euo pipefail

MODE="${1:-plan}"
SITE="${SITE:?SITE required (mall|health)}"
APP_DIR="${APP_DIR:-$HOME/$SITE}"
APP_NAME="${APP_NAME:-$SITE}"
PORT="${PORT:-3300}"
SPARE_PORT="${SPARE_PORT:-$((PORT + 91))}"
HEALTH_PATH="${HEALTH_PATH:-/api/health}"
# pm2 daemon of THIS site (mall runs under ~/.pm2-mall; the health daemon is another one). Exported so every pm2 call below hits the right daemon.
if [ -z "${PM2_HOME:-}" ]; then [ "$SITE" = mall ] && PM2_HOME="$HOME/.pm2-mall" || { echo "PM2_HOME required for SITE=$SITE" >&2; exit 64; }; fi
export PM2_HOME
# the rehearsal instance must never publish or post: social dry-run and every channel flag off, plus any site-specific extras
REHEARSE_OFF="${REHEARSE_OFF:-SOCIAL_DRY_RUN=1 MALL_TG_PUBLIC_ENABLED=0 MALL_FB_ENABLED=0 MALL_IG_ENABLED=0 MALL_THREADS_ENABLED=0 MALL_DISCORD_ENABLED=0 MALL_LINE_DIGEST_ENABLED=0}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups}"
# top-level entries that must stay at the app dir root after the swap (e.g. health: .htaccess, .deploy-lock); copied into the new container, never moved
KEEP_TOP="${KEEP_TOP:-}"
NEW_DIR="$APP_DIR.rel"
OLD_DIR="$APP_DIR.old"
# name:target pairs; "name" is relative to the app dir, "target" is relative to shared/.
SHARED_LINKS="${SHARED_LINKS:-.env:env public/uploads:uploads logs:logs .state:state}"

log() { printf '[migrate:%s] %s\n' "$MODE" "$*"; }
die() { log "ERROR: $*"; exit 1; }

health() { # health <port> -> 0 on 2xx within ~90 s (cold boots under the shared LVE are slow)
  local i; for i in $(seq 1 45); do
    curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$1$HEALTH_PATH" && return 0; sleep 2
  done; return 1
}
uptime_ok() { # PM2 shows APP_NAME online and restarted in the last 120 s (HTTP 200 alone is not proof of a restart)
  pm2 jlist 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const p=JSON.parse(s).find(a=>a.name===process.argv[1]);process.exit(p&&p.pm2_env.status==='online'&&Date.now()-p.pm2_env.pm_uptime<120000?0:1)}catch{process.exit(1)}})" "$APP_NAME"
}
pm2_cwd() { pm2 jlist 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const p=JSON.parse(s).find(a=>a.name===process.argv[1]);console.log(p?p.pm2_env.pm_cwd:'')})" "$APP_NAME"; }

need_legacy() { [ -d "$APP_DIR" ] && [ ! -L "$APP_DIR/current" ] && [ ! -e "$APP_DIR/releases/legacy" ] || die "$APP_DIR is not a legacy app dir (already migrated?)"; }
# A pre-existing releases/ folder (health's old apply-prebuilt builds) does NOT count as migrated: prepare hardlink-copies it into releases/legacy/releases, so relative links such as .next3 -> releases/<ts>/.next3 keep resolving.

plan() {
  need_legacy
  log "app dir     : $APP_DIR ($(du -sh "$APP_DIR" 2>/dev/null | cut -f1))"
  log "pm2 cwd now : $(pm2_cwd)"
  log "free disk   : $(df -h "$APP_DIR" | awk 'NR==2{print $4}') (prepare uses hardlinks: near zero extra for node_modules/.next)"
  log "steps       : backup -> prepare ($NEW_DIR) -> rehearse (port $SPARE_PORT) -> cutover -> keep $OLD_DIR 7 days"
}

# State files (target ends in .json or .sha256, same rule as remote-release.sh) are FILES: never created or synced as directories.
is_file_target() { case "$1" in *.json|*.sha256) return 0 ;; *) return 1 ;; esac; }

backup() {
  need_legacy; mkdir -p "$BACKUP_DIR"
  local out items=() pair p
  out="$BACKUP_DIR/$SITE-pre-releases-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  for pair in $SHARED_LINKS; do p="${pair%%:*}"; [ -e "$APP_DIR/$p" ] && items+=("$p"); done
  [ -f "$APP_DIR/ecosystem.config.cjs" ] && items+=(ecosystem.config.cjs)
  local need_kb avail_kb; need_kb=$(cd "$APP_DIR" && du -sk "${items[@]}" 2>/dev/null | awk '{s+=$1} END{print s+0}'); avail_kb=$(df -Pk "$BACKUP_DIR" | awk 'NR==2{print $4}')
  [ "$avail_kb" -gt $((need_kb + 102400)) ] || die "not enough free disk for the backup (need ~${need_kb} KB + 100 MB, have ${avail_kb} KB)"
  tar -C "$APP_DIR" -czf "$out" "${items[@]}"
  sha256sum "$out" > "$out.sha256"
  log "backup $out ($(du -h "$out" | cut -f1)); items: ${items[*]}"
}

prepare() {
  need_legacy; [ ! -e "$NEW_DIR" ] || die "$NEW_DIR exists; it is only a prepared copy, remove it to start over"
  mkdir -p "$NEW_DIR/releases" "$NEW_DIR/shared"
  local ex=() pair name tgt
  for pair in $SHARED_LINKS; do ex+=(--exclude="/${pair%%:*}"); done
  # Code: hardlink copy, stateful paths excluded (they live in shared/ and are symlinked back).
  rsync -aH --link-dest="$APP_DIR/" "${ex[@]}" "$APP_DIR/" "$NEW_DIR/releases/legacy/"
  # seed the lock hash so the first remote-release.sh release only runs npm install when package-lock.json really changed
  [ -f "$NEW_DIR/releases/legacy/package-lock.json" ] && sha256sum "$NEW_DIR/releases/legacy/package-lock.json" | cut -d" " -f1 > "$NEW_DIR/releases/legacy/.lockhash"
  for pair in $SHARED_LINKS; do
    name="${pair%%:*}"; tgt="${pair##*:}"
    mkdir -p "$(dirname "$NEW_DIR/shared/$tgt")"
    # COPY, not move: the live app keeps working during prepare/rehearse; cutover re-syncs the delta.
    if [ -e "$APP_DIR/$name" ]; then cp -a "$APP_DIR/$name" "$NEW_DIR/shared/$tgt"; else log "absent on host, created empty shared/$tgt: $name"; if is_file_target "$tgt"; then : > "$NEW_DIR/shared/$tgt"; else mkdir -p "$NEW_DIR/shared/$tgt"; fi; fi
    mkdir -p "$(dirname "$NEW_DIR/releases/legacy/$name")"
    ln -sfn "$APP_DIR/shared/$tgt" "$NEW_DIR/releases/legacy/$name" # final path, valid after cutover
  done
  local k; for k in $KEEP_TOP; do [ -e "$APP_DIR/$k" ] && cp -a "$APP_DIR/$k" "$NEW_DIR/$k" && log "kept at top level: $k"; done
  # ROOT_LINKS="name:target ...": relative symlinks at the top of the new dir, for cron/ops scripts that read <app>/<name> at the root.
  for pair in ${ROOT_LINKS:-}; do ln -sfn "${pair##*:}" "$NEW_DIR/${pair%%:*}" && log "root link: ${pair%%:*} -> ${pair##*:}"; done
  ln -sfn releases/legacy "$NEW_DIR/current"
  log "prepared $NEW_DIR (old dir and PM2 untouched)"
}

stop_rehearsal() { # the spare boot registers the app's in-app crons: stop it promptly and make sure it is gone
  kill "$1" 2>/dev/null || true; sleep 2; kill -0 "$1" 2>/dev/null && kill -9 "$1" 2>/dev/null || true
  if curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$SPARE_PORT$HEALTH_PATH"; then log "WARNING: something still answers on $SPARE_PORT; find it by cwd ($NEW_DIR/rehearse-view) and kill it"; fi
}

drop_view() { # copied dirs can be read-only (health: .next*/server/app/_not-found.segments); a failed cleanup must never fail a passed rehearsal
  find "$1" -type d -exec chmod u+w {} + 2>/dev/null || true; rm -rf "$1" 2>/dev/null || log "WARNING: could not fully remove $1 (harmless, it is inside the prepared copy)"
}

rehearse() {
  [ -d "$NEW_DIR/releases/legacy" ] || die "run prepare first"
  # The symlinks point at the FINAL path, so for the rehearsal run from a throwaway view that reads the prepared shared/ copy.
  local view="$NEW_DIR/rehearse-view" pid
  rm -rf "$view"; cp -al "$NEW_DIR/releases/legacy" "$view" 2>/dev/null || rsync -aH --link-dest="$NEW_DIR/releases/legacy/" "$NEW_DIR/releases/legacy/" "$view/"
  local pair name tgt
  for pair in $SHARED_LINKS; do name="${pair%%:*}"; tgt="${pair##*:}"; rm -rf "${view:?}/$name"; ln -s "$NEW_DIR/shared/$tgt" "$view/$name"; done
  # exec inside the backgrounded subshell: $! is then the node process itself, so kill reaches it (a plain && list left the server running).
  ( cd "$view" && exec env $REHEARSE_OFF PORT="$SPARE_PORT" NODE_ENV=production node node_modules/next/dist/bin/next start -p "$SPARE_PORT" ) >"$NEW_DIR/rehearse.log" 2>&1 &
  echo $! > "$NEW_DIR/rehearse.pid"
  pid="$(cat "$NEW_DIR/rehearse.pid")"
  if health "$SPARE_PORT"; then stop_rehearsal "$pid"; drop_view "$view"; log "rehearsal OK on port $SPARE_PORT"
  else stop_rehearsal "$pid"; die "rehearsal FAILED, see $NEW_DIR/rehearse.log; nothing live was touched"; fi
}

restart_from() { # restart_from <dir>: PM2 cwd = <dir>, confirmed by uptime AND health
  ( cd "$1" && { pm2 delete "$APP_NAME" >/dev/null 2>&1 || true; } && pm2 start ecosystem.config.cjs --only "$APP_NAME" --update-env ) >/dev/null
  pm2 save >/dev/null 2>&1 || true
  sleep 3; uptime_ok && health "$PORT"
}

cutover() {
  need_legacy; [ -d "$NEW_DIR/releases/legacy" ] || die "run prepare + rehearse first"
  [ ! -e "$OLD_DIR" ] || die "$OLD_DIR already exists (previous cutover?)"
  log "final delta sync of stateful paths (live app still running)"
  local pair name tgt
  for pair in $SHARED_LINKS; do name="${pair%%:*}"; tgt="${pair##*:}"
    if is_file_target "$tgt"; then [ -f "$APP_DIR/$name" ] && cp -p "$APP_DIR/$name" "$NEW_DIR/shared/$tgt" || true
    else [ -e "$APP_DIR/$name" ] && rsync -a --delete "$APP_DIR/$name/" "$NEW_DIR/shared/$tgt/" 2>/dev/null || true; fi
  done
  [ -f "$APP_DIR/.env" ] && cp -p "$APP_DIR/.env" "$NEW_DIR/shared/env"
  log "swap: $APP_DIR -> $OLD_DIR, $NEW_DIR -> $APP_DIR"
  if ! { mv -T "$APP_DIR" "$OLD_DIR" && mv -T "$NEW_DIR" "$APP_DIR"; }; then
    [ -d "$OLD_DIR" ] && [ ! -d "$APP_DIR" ] && mv -T "$OLD_DIR" "$APP_DIR"; die "swap failed, restored"
  fi
  if restart_from "$APP_DIR/current"; then log "cutover OK (pm2 cwd $(pm2_cwd)); keep $OLD_DIR 7 days"
  else log "cutover FAILED uptime/health: rolling back"; rollback_inner; die "rolled back to the old dir"; fi
}

rollback_inner() {
  [ -d "$OLD_DIR" ] || die "no $OLD_DIR to roll back to"
  pm2 delete "$APP_NAME" >/dev/null 2>&1 || true
  [ -d "$APP_DIR" ] && mv -T "$APP_DIR" "$APP_DIR.failed-$(date -u +%Y%m%dT%H%M%S)"
  mv -T "$OLD_DIR" "$APP_DIR"
  restart_from "$APP_DIR" || die "rollback restart failed: check pm2 logs $APP_NAME"
  log "rollback OK (pm2 cwd $(pm2_cwd))"
}

case "$MODE" in
  plan) plan ;; backup) backup ;; prepare) prepare ;; rehearse) rehearse ;; cutover) cutover ;;
  rollback) rollback_inner ;; *) die "unknown mode $MODE" ;;
esac
