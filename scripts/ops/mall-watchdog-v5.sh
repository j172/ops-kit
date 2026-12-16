#!/usr/bin/env bash
# mall 看門狗 v5（P-095 / Q360(a)，2026-11-21）：cron 每分鐘執行。
#  1) 預防性重啟：主機約在 PM2 daemon 啟動 6 小時後砍掉它。~/.pm2-mall 的 daemon 跑超過 PLAN_AGE_MIN（預設 345 分＝5h45m）
#     就有計畫地重啟（pm2 kill → start ecosystem --only mall → pm2 save），只停幾秒。
#     若計畫時間會落在台灣尖峰 18:00–23:00（UTC 10:00–15:00），改在 UTC 09:45–10:00 之間提早重啟。
#     計畫重啟只寫紀錄（~/ops/mall-planned-restart.log），不發 Telegram。
#  2) 執行 repo 的看門狗（scripts/mall-watchdog.sh，flock -n 核心鎖），它做了 start／restart（非計畫停機）就發 TG；
#     之後 /api/health 回 200 再發一次 recovered。
# 安全：整支用 flock -n 的 fd 鎖（行程結束即釋放，不留過期鎖檔），pm2 指令一律關閉該 fd（9>&-），避免 daemon 繼承鎖。
#       部署鎖（~/.deploy-lock，60 分內）存在時不做計畫重啟。DRY=1 只印出判斷、不動作。
# 金鑰只在執行期從 ~/mall_app/.env 讀入環境變數，不寫檔、不印出。
APP="$HOME/mall_app"
CUR="$APP/current" # releases layout (12-12): the app, ecosystem file and scripts live in the current release; settings are shared/env (12-16 incident)
OPS="$HOME/ops"
export PM2_HOME="$HOME/.pm2-mall"
LOG="$APP/logs/watchdog.log"
PLOG="$OPS/mall-planned-restart.log"
FLAG="$OPS/mall-watchdog.notified"
NOTIFY="$CUR/scripts/ops/notify/telegram.cjs"
PLAN_AGE_MIN="${PLAN_AGE_MIN:-345}"
DRY="${DRY:-0}"

exec 9>"$OPS/.mall-watchdog-v5.lock"
command -v flock >/dev/null 2>&1 && { flock -n 9 || exit 0; }

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1

load_env() {
  local k v
  for k in TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID; do
    v="$(grep -m1 "^$k=" "$APP/shared/env" 2>/dev/null | cut -d= -f2- | sed -E "s/^['\"]//; s/['\"]\$//")"
    export "$k=$v"
  done
}
plog() { echo "$(date -u +%FT%TZ) $*" >> "$PLOG"; }

# ---- 0) 帳號空間警示（站長：配額 40 GB；警告 85%＝34 GB、嚴重 92%＝36.8 GB；絕不自動刪檔） ----
# du 很慢，不每分鐘跑：每小時第 7 分在背景重算一次 `du -sk ~` 寫入快取（低優先、逾時 15 分）；第 37 分讀快取判斷並發 TG（每天每級最多一則）。
QUOTA_KB="${QUOTA_KB:-41943040}"          # 40 GB
WARN_PCT="${DISK_WARN_PCT:-85}"; CRIT_PCT="${DISK_CRIT_PCT:-92}"
DU_CACHE="$OPS/.home-du.kb"
min_now="$(date -u +%M)"
if [ "$min_now" = "07" ] && [ "$DRY" != 1 ]; then
  ( nice -n 19 timeout 900 du -sk "$HOME" 2>/dev/null | awk '{print $1}' > "$DU_CACHE.tmp" && [ -s "$DU_CACHE.tmp" ] && mv "$DU_CACHE.tmp" "$DU_CACHE" ) 9>&- >/dev/null 2>&1 &
fi
if [ "$min_now" = "37" ] || [ "$DRY" = 1 ]; then
  used_kb="$(cat "$DU_CACHE" 2>/dev/null)"
  if [ -n "$used_kb" ]; then
    pct=$(( used_kb * 100 / QUOTA_KB ))
    used_gb="$(awk -v k="$used_kb" 'BEGIN{printf "%.1f", k/1048576}')"
    [ "$DRY" = 1 ] && echo "home_used=${used_gb}GB pct=${pct} warn=${WARN_PCT} crit=${CRIT_PCT} (cache $(stat -c %y "$DU_CACHE" 2>/dev/null | cut -c1-16))"
    level=""
    [ "$pct" -ge "$WARN_PCT" ] && level="warn"
    [ "$pct" -ge "$CRIT_PCT" ] && level="critical"
    if [ -n "$level" ] && [ "$DRY" != 1 ]; then
      load_env
      msg="帳號空間已用 ${used_gb} GB／40 GB（${pct}%，門檻 警告 ${WARN_PCT}%／嚴重 ${CRIT_PCT}%）。看門狗不會自動刪檔；圖片部署前會先估算，超過 90% 會拒絕部署。請人工清理。"
      [ -f "$NOTIFY" ] && ( timeout 20 node "$NOTIFY" quota "mall-disk-$level" "mall 主機空間用量偏高（$level）" "$msg" --daily >/dev/null 2>&1 ) 9>&-
      echo "$(date -u +%FT%TZ) disk $level: $msg" >> "$OPS/mall-disk-alert.log"
    fi
  elif [ "$DRY" = 1 ]; then
    echo "home_used=unknown (no du cache yet; first computed at minute 07)"
  fi
fi

# ---- 1) 預防性重啟判斷 ----
pid="$(cat "$PM2_HOME/pm2.pid" 2>/dev/null)"
age_min=-1
if [ -n "$pid" ] && [ -d "/proc/$pid" ]; then
  age_min=$(( $(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ' || echo 0) / 60 ))
fi
now_min=$(( 10#$(date -u +%H) * 60 + 10#$(date -u +%M) ))     # 今天 UTC 的第幾分鐘
plan_in=$(( PLAN_AGE_MIN - age_min ))                         # 距計畫重啟還有幾分鐘
plan_at=$(( (now_min + plan_in) % 1440 ))
reason=""
if [ "$age_min" -ge 0 ]; then
  if [ "$age_min" -ge "$PLAN_AGE_MIN" ]; then
    reason="daemon age ${age_min}m >= ${PLAN_AGE_MIN}m"
  elif [ "$now_min" -ge 585 ] && [ "$now_min" -lt 600 ] && [ "$plan_at" -ge 600 ] && [ "$plan_at" -lt 900 ] && [ "$age_min" -ge 30 ]; then
    reason="early: planned restart would fall at UTC $((plan_at/60)):$(printf %02d $((plan_at%60))) (TW peak 18-23), daemon age ${age_min}m"
  fi
fi
if [ -n "$reason" ] && [ -f "$HOME/.deploy-lock" ] && [ -n "$(find "$HOME/.deploy-lock" -mmin -60 2>/dev/null)" ]; then
  reason=""; [ "$DRY" = 1 ] && echo "deploy lock active -> skip planned restart"
fi
if [ "$DRY" = 1 ]; then
  echo "pid=$pid age_min=$age_min now_utc_min=$now_min plan_in=$plan_in plan_at_utc_min=$plan_at decision=${reason:-none}"
  exit 0
fi
if [ -n "$reason" ]; then
  plog "planned restart start: $reason"
  ( cd "$(readlink -f "$CUR")" && pm2 kill >/dev/null 2>&1; pm2 start ecosystem.config.cjs --only mall --update-env >/dev/null 2>&1; pm2 save >/dev/null 2>&1 ) 9>&-
  ok=000
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    sleep 5
    ok="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 http://127.0.0.1:3300/api/health || echo 000)"
    [ "$ok" = 200 ] && break
  done
  plog "planned restart done: health=$ok"
  exit 0   # 這一輪不再跑看門狗，下一分鐘照常
fi

# ---- 2) repo 看門狗 + 非計畫重啟通知 ----
before=$( [ -f "$LOG" ] && wc -l < "$LOG" || echo 0 )
( timeout -k 10 240 bash "$CUR/scripts/mall-watchdog.sh" >/dev/null 2>&1 ) 9>&-
after=$( [ -f "$LOG" ] && wc -l < "$LOG" || echo 0 )
[ "$after" -lt "$before" ] && before=0

if [ "$after" -gt "$before" ]; then
  new="$(tail -n "$((after - before))" "$LOG")"
  if printf '%s\n' "$new" | grep -qE ' (start|restart)( |$)'; then
    load_env
    [ -f "$NOTIFY" ] && ( timeout 20 node "$NOTIFY" pm2-restart mall "mall 停機，看門狗已重啟" "$new" >/dev/null 2>&1 ) 9>&-
    : > "$FLAG"
    exit 0
  fi
fi
if [ -f "$FLAG" ]; then
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 http://127.0.0.1:3300/api/health || echo 000)"
  if [ "$code" = 200 ]; then
    load_env
    [ -f "$NOTIFY" ] && ( timeout 20 node "$NOTIFY" recovered mall "mall 已恢復" "health 回 200" >/dev/null 2>&1 ) 9>&-
    rm -f "$FLAG"
  fi
fi
exit 0
