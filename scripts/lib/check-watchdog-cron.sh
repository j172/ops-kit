#!/usr/bin/env bash
# Q425：部署後確認 mall 看門狗 v5 的 cron 還在（docs/RUNBOOK-503.md §6.2）。由 scripts/deploy-remote.sh 在重啟與健康檢查之後呼叫。
#
# 檢查（缺任一個就視為缺失）：
#   1. crontab 裡有 `# BEGIN mall watchdog` 標記；
#   2. 有一行「未被註解」的 mall-watchdog-v5.sh 排程。
# 缺失時：在 stderr 印出醒目的 ERROR、用 scripts/ops/notify/telegram.cjs 發 Telegram（事件 watchdog-missing、key mall），結束碼 2。
# **只警告，絕不自動重裝 cron**（安裝步驟見 RUNBOOK-503 §6.2，要人工做）。
#
# 金鑰：只在這裡從 $APP_DIR/.env 的 TELEGRAM_BOT_TOKEN／TELEGRAM_CHAT_ID 讀進這個行程的環境變數，不寫檔、不印出。
# 可用環境變數（測試用）：APP_DIR（預設目前目錄）、NOTIFY_JS（預設 scripts/ops/notify/telegram.cjs）、CRONTAB_BIN（預設 crontab）。
# 結束碼：0＝cron 在；2＝缺失（已警告）。通知失敗不影響結束碼。

APP_DIR="${APP_DIR:-$(pwd)}"
NOTIFY_JS="${NOTIFY_JS:-$APP_DIR/scripts/ops/notify/telegram.cjs}"
CRONTAB_BIN="${CRONTAB_BIN:-crontab}"

list="$("$CRONTAB_BIN" -l 2>/dev/null || true)"

missing=""
printf '%s\n' "$list" | grep -q '# BEGIN mall watchdog' || missing="${missing}「# BEGIN mall watchdog」區塊標記 "
printf '%s\n' "$list" | grep -E -q '^[[:space:]]*[^#[:space:]].*mall-watchdog-v5\.sh' || missing="${missing}未註解的 mall-watchdog-v5.sh 排程行 "

if [ -z "$missing" ]; then
  echo "[Deploy] watchdog cron OK（v5 排程在 crontab）"
  exit 0
fi

{
  echo "[Deploy] ================================================================"
  echo "[Deploy] ERROR: mall 看門狗 v5 的 cron 不見了（缺：${missing% }）。"
  echo "[Deploy] 主機約每 6 小時會砍掉 PM2 主程序，沒有看門狗網站就可能再次長時間 503（2026-11-20 事故）。"
  echo "[Deploy] 不會自動重裝；請依 docs/RUNBOOK-503.md §6.2「安裝」人工補上，並確認 crontab -l | grep mall-watchdog。"
  echo "[Deploy] ================================================================"
} >&2

# Telegram：金鑰只從 .env 讀入環境變數（不印出）；node 或腳本不存在時略過通知，仍回報缺失。
if [ -f "$NOTIFY_JS" ]; then
  for k in TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID; do
    v="$(grep -m1 "^$k=" "$APP_DIR/.env" 2>/dev/null | cut -d= -f2- | sed -E "s/^['\"]//; s/['\"]\$//")"
    [ -n "$v" ] && export "$k=$v"
  done
  timeout 20 node "$NOTIFY_JS" watchdog-missing mall "mall 看門狗 cron 不見了" "部署後檢查：crontab 缺 ${missing% }。請依 RUNBOOK-503 §6.2 人工補上（部署不會自動重裝）。" >/dev/null 2>&1 || true
fi
exit 2
