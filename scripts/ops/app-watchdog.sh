#!/usr/bin/env bash
# 共用應用看門狗（mall／health）：設定檔驅動，cron 每個 app 一行。
#   3-58/5 * * * * /path/scripts/ops/app-watchdog.sh /path/scripts/ops/conf/mall.conf   （載入 nvm 見契約 §6）
# 用法：app-watchdog.sh <app.conf> [--dry-run]（或環境變數 DRY_RUN=1）
# 規格與參數表：docs/OPS-SHARED-CONTRACT.md。只動自己的 PM2_HOME 與自己的 app，絕不碰他方。
# 行為：
#   health 200 → 結束；503 → 預設只記錄不重啟（HEALTH_503_MODE=body 時只有 body 是「依賴不可用」才放過）
#   連不上 → BUILD_ID 剛換版寬限／暫停檔／apply 鎖／apply PID 存活就等待（逾時放棄，不重啟）
#   → app 不在 PM2 就 startOrRestart 自己 → app 在 PM2 但「連續 N 次（預設 3）」連不上才 startOrRestart。
#   MAX_DAEMON_AGE_MIN>0 時，自己的 PM2 daemon 年齡達標就重生 daemon 並只啟動自己的 app（0＝停用）。
#   所有 pm2 指令（jlist／kill／START_CMD）一律先 flock -x -o "$PM2_HOME/recovery.lock"；
#   -o 與 9>&- 讓 pm2 daemon 不繼承鎖 fd（否則 daemon 會永遠握鎖）。
#   帳號 task 數（ps -u $USER -L）≥ NPROC_GUARD（預設 65，帳號上限 100）時不 spawn，只記錄。
#   守門：PM2_HOME 必須等於 EXPECTED_PM2_HOME；等於 $HOME/.pm2（預設，與他方共用）時除非 ALLOW_DEFAULT_PM2_HOME=1 否則拒絕。
#   --dry-run：只印出收集到的狀態、判斷與將執行的指令；不執行 pm2 start／restart／kill、不寫狀態檔／紀錄檔、不取鎖。
# 可用環境變數覆寫（測試用）：WATCHDOG_STATE_DIR、WATCHDOG_WAIT_SEC、WATCHDOG_FAIL_THRESHOLD、WATCHDOG_LOG_MAX_LINES、
#   WATCHDOG_HEALTH_RETRY_SEC、WATCHDOG_HEALTH_INTERVAL、WATCHDOG_HEALTH_TIMEOUT_SEC、WATCHDOG_NPROC_GUARD、WATCHDOG_NOW（epoch 秒）。
set -uo pipefail

CONF="" DRY_RUN="${DRY_RUN:-0}"
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    *) [ -z "$CONF" ] && CONF="$a" ;;
  esac
done
[ -n "$CONF" ] && [ -f "$CONF" ] || { echo "用法：app-watchdog.sh <app.conf> [--dry-run]" >&2; exit 2; }
# shellcheck disable=SC1090
source "$CONF"
for v in NAME PM2_HOME PORT HEALTH_URL CWD START_CMD; do
  [ -n "${!v:-}" ] || { echo "app-watchdog: $CONF 缺少 $v" >&2; exit 2; }
done
PAUSE_FILE="${PAUSE_FILE:-}"
APPLY_LOCK="${APPLY_LOCK:-}"
APPLY_PID_FILE="${APPLY_PID_FILE:-}"
BUILD_ID_FILE="${BUILD_ID_FILE:-}"
BUILD_GRACE_SEC="${BUILD_GRACE_SEC:-300}"
HEALTH_503_MODE="${HEALTH_503_MODE:-log}"
HEALTH_TIMEOUT_SEC="${WATCHDOG_HEALTH_TIMEOUT_SEC:-${HEALTH_TIMEOUT_SEC:-30}}"
MAX_DAEMON_AGE_MIN="${MAX_DAEMON_AGE_MIN:-0}"
APPLY_LOCK_MODE="${APPLY_LOCK_MODE:-mtime}"
HEALTH_RETRY_SEC="${WATCHDOG_HEALTH_RETRY_SEC:-${HEALTH_RETRY_SEC:-30}}"
HEALTH_INTERVAL="${WATCHDOG_HEALTH_INTERVAL:-5}"
NPROC_GUARD="${WATCHDOG_NPROC_GUARD:-${NPROC_GUARD:-65}}"
USER="${USER:-$(id -un 2>/dev/null || echo unknown)}"
STATE_DIR="${WATCHDOG_STATE_DIR:-${HOME:-/tmp}/.watchdog}"
WAIT_SEC="${WATCHDOG_WAIT_SEC:-${WAIT_SEC:-300}}"
FAIL_THRESHOLD="${WATCHDOG_FAIL_THRESHOLD:-3}"
LOG_MAX_LINES="${WATCHDOG_LOG_MAX_LINES:-2000}"
LOG="$STATE_DIR/$NAME.log"
FAIL_FILE="$STATE_DIR/$NAME.fails"
NOTIFY_JS="${NOTIFY_JS:-}"            # 選用：scripts/ops/notify/telegram.cjs 的路徑；空＝不通知（金鑰只從環境變數讀，見契約 §8）
NOTIFY_FLAG="$STATE_DIR/$NAME.notified"
DRY=0; [ "$DRY_RUN" = "1" ] && DRY=1

log() {
  if [ "$DRY" = 1 ]; then printf '[dry-run] %s\n' "$*"; return 0; fi
  printf '%s [%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$NAME" "$*" >> "$LOG"
}

# 守門：只允許動「conf 宣告」的 PM2_HOME，且不得是與他方共用的預設 ~/.pm2
norm() { local p="$1"; while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done; printf '%s' "$p"; }
refuse() {
  echo "app-watchdog: 拒絕執行：$*" >&2
  if [ "$DRY" != 1 ] && mkdir -p "$STATE_DIR" 2>/dev/null; then
    printf '%s [%s] 拒絕執行：%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$NAME" "$*" >> "$LOG" 2>/dev/null || true
  fi
  exit 3
}
EXPECTED_PM2_HOME="${EXPECTED_PM2_HOME:-}"
[ -n "$EXPECTED_PM2_HOME" ] || refuse "conf 沒有宣告 EXPECTED_PM2_HOME"
[ "$(norm "$PM2_HOME")" = "$(norm "$EXPECTED_PM2_HOME")" ] || refuse "PM2_HOME（$PM2_HOME）不等於 EXPECTED_PM2_HOME（$EXPECTED_PM2_HOME）"
if [ "$(norm "$PM2_HOME")" = "$(norm "${HOME:-}/.pm2")" ] && [ "${ALLOW_DEFAULT_PM2_HOME:-0}" != "1" ]; then
  refuse "PM2_HOME 是與他方共用的預設 \$HOME/.pm2（pm2 kill 會殺到他方）；確需使用請在 conf 明確設 ALLOW_DEFAULT_PM2_HOME=1"
fi

[ "$DRY" = 1 ] || mkdir -p "$STATE_DIR"
truncate_log() {
  [ -f "$LOG" ] || return 0
  local n; n=$(wc -l < "$LOG")
  if [ "$n" -gt "$LOG_MAX_LINES" ]; then
    tail -n $((LOG_MAX_LINES / 2)) "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  fi
}
# Telegram 通知（best-effort：逾時 20 秒、失敗不影響看門狗；dry-run 與未設 NOTIFY_JS 時不動作；9>&- 不讓子行程繼承防重疊鎖）
notify() {
  [ "$DRY" = 1 ] && return 0
  [ -n "$NOTIFY_JS" ] && [ -f "$NOTIFY_JS" ] || return 0
  command -v node >/dev/null 2>&1 || return 0
  ( timeout 20 node "$NOTIFY_JS" "$@" ) 9>&- >/dev/null 2>&1 || true
}
set_fails() { if [ "$DRY" = 1 ]; then log "（不寫入）失敗計數 → $1"; else echo "$1" > "$FAIL_FILE"; fi; }

export PM2_HOME
RECOVERY_LOCK="$PM2_HOME/recovery.lock"
if [ "$DRY" != 1 ]; then
  # 防重疊：同一個 app 同時只跑一份（cron 頻繁，等待期間可能超過一輪）
  exec 9> "$STATE_DIR/$NAME.flock"
  flock -n 9 || exit 0
  truncate_log
  mkdir -p "$PM2_HOME"
fi
# 所有 pm2 指令都經此取排他鎖（與部署／他方復原流程互斥）；dry-run 不取鎖
#   -o：子行程不繼承鎖 fd。否則 pm2 daemon（由 pm2 CLI 常駐生出）會一直握著鎖，之後所有 pm2 指令永遠卡住。
locked() { if [ "$DRY" = 1 ]; then "$@"; else flock -x -o "$RECOVERY_LOCK" "$@"; fi; }
HEAVY=()
command -v ionice >/dev/null 2>&1 && HEAVY=(nice -n 19 ionice -c2 -n7)

# 只放 503 回應 body 的資料暫存檔（不執行；主機 /tmp 為 noexec 也無妨）
BODY_TMP="$(mktemp "${TMPDIR:-/tmp}/watchdog-body.XXXXXX" 2>/dev/null || echo /dev/null)"
trap '[ "$BODY_TMP" = /dev/null ] || rm -f "$BODY_TMP"' EXIT
health_code() {
  : > "$BODY_TMP" 2>/dev/null || true
  curl -s -o "$BODY_TMP" -m "$HEALTH_TIMEOUT_SEC" -w '%{http_code}' "$HEALTH_URL" 2>/dev/null || true
}

# 200／503 立即回傳；其餘（連不上）重試至 HEALTH_RETRY_SEC 秒（涵蓋冷啟動）
health_code_retry() {
  local c waited=0
  while :; do
    c=$(health_code)
    { [ "$c" = "200" ] || [ "$c" = "503" ]; } && { echo "$c"; return; }
    [ "$waited" -ge "$HEALTH_RETRY_SEC" ] && { echo "$c"; return; }
    sleep "$HEALTH_INTERVAL"; waited=$((waited + HEALTH_INTERVAL))
  done
}

# 帳號 task（含執行緒）數；NPROC 上限 100，達門檻就不 spawn
task_count() { ps -u "$USER" -L -o lwp= 2>/dev/null | wc -l | tr -d ' '; }
spawn_ok() {
  local n; n=$(task_count)
  if [ "${n:-0}" -ge "$NPROC_GUARD" ] 2>/dev/null; then log "帳號 task 數 ${n} ≥ ${NPROC_GUARD}，不 spawn，只記錄"; return 1; fi
  return 0
}

# PID 檔解析：只取第一行、去空白（容許結尾換行）；非純數字視為沒有部署中。
# 注意 PID 重用：程序已結束、PID 被別的程序拿走時，kill -0 仍會成功而誤判為「部署中」，
# 最壞後果是等到 WAIT_SEC 逾時（預設 300 秒）本輪不重啟，下輪再判斷；不會誤殺任何程序（kill -0 只檢查存活）。
pid_file_alive() { # $1=檔案；存活回 0 並設 ALIVE_PID
  local lp; ALIVE_PID=""
  [ -f "$1" ] || return 1
  lp=$(head -n1 "$1" 2>/dev/null | tr -d '[:space:]')
  [[ "$lp" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$lp" 2>/dev/null || return 1
  ALIVE_PID="$lp"; return 0
}

# BUILD_ID 換版寬限：檔案 mtime 距今 < BUILD_GRACE_SEC 秒不介入；未設定＝停用；已設定但不存在＝無寬限並記警告
NOW="${WATCHDOG_NOW:-$(date +%s)}"
GRACE_REASON=""
if [ -n "$BUILD_ID_FILE" ]; then
  if [ ! -e "$BUILD_ID_FILE" ]; then
    log "警告：BUILD_ID_FILE 不存在（$BUILD_ID_FILE），視為無換版寬限"
  elif bm=$(stat -c %Y "$BUILD_ID_FILE" 2>/dev/null) && [[ "$bm" =~ ^[0-9]+$ ]]; then
    bage=$((NOW - bm))
    [ "$bage" -lt "$BUILD_GRACE_SEC" ] && GRACE_REASON="剛換版（BUILD_ID ${bage} 秒前更新 < ${BUILD_GRACE_SEC} 秒）"
  fi
fi

blocked() {
  [ -n "$PAUSE_FILE" ] && [ -e "$PAUSE_FILE" ] && { echo "暫停檔 $PAUSE_FILE"; return 0; }
  if [ -n "$APPLY_PID_FILE" ] && pid_file_alive "$APPLY_PID_FILE"; then echo "apply PID 檔 $APPLY_PID_FILE（PID $ALIVE_PID 存活）"; return 0; fi
  if [ -n "$APPLY_LOCK" ] && [ -e "$APPLY_LOCK" ]; then
    # ~/.deploy-lock 是 deployLock.cjs 以 wx 建立的 JSON 檔（非 flock）：存在且未逾 60 分鐘即視為部署中
    if [ "$APPLY_LOCK_MODE" = "pid" ]; then
      if pid_file_alive "$APPLY_LOCK"; then echo "apply 鎖 $APPLY_LOCK（PID $ALIVE_PID 存活）"; return 0; fi
    elif [ -n "$(find "$APPLY_LOCK" -mmin -60 2>/dev/null)" ]; then echo "apply 鎖 $APPLY_LOCK"; return 0; fi
  fi
  return 1
}

start_self() {
  spawn_ok || return 0
  if [ "$DRY" = 1 ]; then
    log "將執行（cwd $CWD，PM2_HOME=$PM2_HOME；$1）：$START_CMD"
    return 0
  fi
  log "執行：$START_CMD（$1）"
  # 9>&-：不讓 pm2 daemon 繼承防重疊鎖（fd 9），否則看門狗重啟一次後每輪 flock -n 都失敗而永遠靜默退出
  ( cd "$CWD" && "${HEAVY[@]}" flock -x -o "$RECOVERY_LOCK" bash -c "$START_CMD" ) 9>&- >> "$LOG" 2>&1 || log "START_CMD 失敗（exit $?）"
  notify pm2-restart "$NAME" "PM2 重啟 $NAME" "看門狗重啟 $NAME（$1）"
  : > "$NOTIFY_FLAG"
  set_fails 0
}

# dry-run 不冒險拉起 daemon：先看 $PM2_HOME/pm2.pid 指向的程序是否存活（檔案不存在、非數字、程序已死＝daemon 不在），
# 不在就完全不呼叫 pm2（含 jlist，因為 pm2 jlist 在 daemon 不在時會順帶啟動它），直接視為「app 不在 PM2」
app_in_pm2() {
  if [ "$DRY" = 1 ] && ! pid_file_alive "$PM2_HOME/pm2.pid"; then
    log "daemon 不在（$PM2_HOME/pm2.pid 無存活程序）→ 將執行 start；dry-run 不呼叫 pm2"
    return 1
  fi
  locked pm2 jlist 9>&- 2>/dev/null | grep -q "\"name\":\"$NAME\""
}

daemon_age_min() {
  local pidf="$PM2_HOME/pm2.pid" pid secs
  [ -f "$pidf" ] || return 1
  pid=$(tr -dc '0-9' < "$pidf"); [ -n "$pid" ] || return 1
  secs=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')
  [ -n "$secs" ] || return 1
  echo $((secs / 60))
}

[ "$DRY" = 1 ] && log "狀態：NAME=$NAME PM2_HOME=$PM2_HOME HEALTH_URL=$HEALTH_URL 逾時=${HEALTH_TIMEOUT_SEC}s 503模式=$HEALTH_503_MODE 寬限=${GRACE_REASON:-無}"

# ① 主動重生自己的 daemon（只動自己的 PM2_HOME；暫停／apply／換版寬限期間不做）
if [ "$MAX_DAEMON_AGE_MIN" -gt 0 ] 2>/dev/null && [ -z "$GRACE_REASON" ] && ! blocked >/dev/null; then
  if age=$(daemon_age_min) && [ "$age" -ge "$MAX_DAEMON_AGE_MIN" ]; then
    spawn_ok || exit 0
    log "daemon 年齡 ${age} 分 ≥ ${MAX_DAEMON_AGE_MIN}，重生自己的 daemon"
    if [ "$DRY" = 1 ]; then
      log "將執行：pm2 kill（PM2_HOME=$PM2_HOME）"
    else
      "${HEAVY[@]}" flock -x -o "$RECOVERY_LOCK" pm2 kill 9>&- >> "$LOG" 2>&1 || true
    fi
    start_self "daemon 重生"
    exit 0
  fi
fi

code=$(health_code_retry)
[ "$DRY" = 1 ] && log "health 回應：HTTP ${code:-000}"
if [ "$code" = "200" ]; then
  set_fails 0
  # 先前通知過重啟，現在回 200 → 發一則「已恢復」並清旗標
  if [ "$DRY" != 1 ] && [ -f "$NOTIFY_FLAG" ]; then notify recovered "$NAME" "已恢復" "$NAME health 回 200"; rm -f "$NOTIFY_FLAG"; fi
  exit 0
fi
if [ "$code" = "503" ]; then
  if [ "$HEALTH_503_MODE" = "body" ]; then
    # 只有 body 是 {"status":"error","db":"down"|"error"} 才是「依賴不可用」；其他 503（Next／代理錯誤頁）當 app 異常
    if grep -Eq '"status"[[:space:]]*:[[:space:]]*"error"' "$BODY_TMP" 2>/dev/null && grep -Eq '"db"[[:space:]]*:[[:space:]]*"(down|error)"' "$BODY_TMP" 2>/dev/null; then
      log "health 503（依賴不可用：資料庫）：只記錄，不重啟"; exit 0
    fi
    log "health 503 但 body 不是依賴不可用 → 視為 app 異常"
  else
    log "health 503（DB 異常？）：只記錄，不重啟"; exit 0
  fi
fi

log "health 連不上或異常（HTTP ${code:-000}）"
if [ -n "$GRACE_REASON" ]; then log "$GRACE_REASON，不介入"; exit 0; fi
waited=0
if [ "$DRY" = 1 ]; then
  if reason=$(blocked); then log "將等待最多 ${WAIT_SEC} 秒（$reason），逾時本輪不重啟；不執行任何 pm2 指令"; exit 0; fi
else
  while reason=$(blocked); do
    if [ "$waited" -ge "$WAIT_SEC" ]; then log "等待逾時（$reason），本輪不重啟"; exit 0; fi
    [ "$waited" -eq 0 ] && log "等待：$reason"
    sleep 5; waited=$((waited + 5))
  done
  if [ "$waited" -gt 0 ]; then
    code=$(health_code)
    [ "$code" = "200" ] && { set_fails 0; log "等待後已恢復"; exit 0; }
  fi
fi

spawn_ok || exit 0
if ! app_in_pm2; then start_self "app 不在 PM2"; exit 0; fi

fails=$(cat "$FAIL_FILE" 2>/dev/null || echo 0); fails=$((fails + 1)); set_fails "$fails"
if [ "$fails" -ge "$FAIL_THRESHOLD" ]; then start_self "連續 ${fails} 次失敗"; else log "連續失敗 ${fails}/${FAIL_THRESHOLD}，先不重啟"; fi
exit 0
