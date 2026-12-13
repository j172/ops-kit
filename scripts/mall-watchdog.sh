#!/usr/bin/env bash
# mall 看門狗的 crontab 入口（規則見 scripts/lib/watchdogDecision.cjs）。主機帳號的 crontab 只加這一行：
#   3-58/5 * * * * bash $HOME/mall_app/scripts/mall-watchdog.sh >/dev/null 2>&1
# （3-58/5 = 每小時第 3、8、13…58 分，錯開整點尖峰。）設定用環境變數（WATCHDOG_RSS_LIMIT_MB 等，見 docs/RUNBOOK-503.md §6.1），
# 需要時寫在 crontab 該行指令前面；暫停：touch ~/ops/mall-watchdog.pause，恢復：rm 它。
# cron 的 PATH 沒有 nvm，這裡載入 nvm 的 default（與 health 相同的 node／pm2），PM2 主程序被重新生出來時才不會換 Node 版本；
# mall 自己的 Node 由 ecosystem.config.cjs 的 interpreter 決定。
cd "$(dirname "$0")/.." || exit 1
export PM2_HOME="${MALL_PM2_HOME:-$HOME/.pm2-mall}"   # 2026-11-11 mall 獨立 PM2 daemon
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
# shellcheck disable=SC1091
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
# 上一輪還沒跑完（例如 pm2 指令卡住）就跳過這輪，不疊加
if command -v flock >/dev/null 2>&1; then
  exec flock -n "${TMPDIR:-/tmp}/mall-watchdog.lock" node scripts/mall-watchdog.mjs
fi
exec node scripts/mall-watchdog.mjs
