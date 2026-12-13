// mall 看門狗的設定解析與 pm2 指令建構。純函式：環境變數與 HOME 由呼叫端注入，不碰檔案系統、不執行任何指令。
// 判斷規則在 scripts/lib/watchdogDecision.cjs；收集與執行在 scripts/mall-watchdog.mjs。
const DEFAULTS = Object.freeze({
  // 主機已升級 Launch 3GB／2CPU（cPanel 實測帳號約 1.02 GB）；舊值 700 在升級後會讓 PM2 缺席時永遠不啟動 mall
  rssLimitMb: 2200,
  pauseWarnHours: 24,
  buildGraceSec: 300,
  // 與 VPS 簡化版的 curl -m 30 一致（舊 repo 版是 10 秒；大型頁面冷啟動時 10 秒容易誤判）
  healthTimeoutMs: 30_000,
  port: '3300',
});

/** 嚴格的正整數：只接受純數字字串（拒絕 '1e3'、'12.5'、'700MB'、'-5'、'0'）。 */
function positiveInt(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} home 使用者家目錄（預設暫停檔 $HOME/ops/mall-watchdog.pause）
 * @returns {{ rssLimitMb: number, pauseFile: string, pauseWarnHours: number, buildGraceSec: number, healthTimeoutMs: number, port: string, warnings: string[] }}
 */
function resolveConfig(env, home) {
  const warnings = [];
  const intVar = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = positiveInt(raw);
    if (n === null) {
      warnings.push(`${name}=${JSON.stringify(raw)} 不是正整數，改用預設值 ${fallback}`);
      return fallback;
    }
    return n;
  };
  return {
    rssLimitMb: intVar('WATCHDOG_RSS_LIMIT_MB', DEFAULTS.rssLimitMb),
    pauseFile: env.WATCHDOG_PAUSE_FILE || `${home}/ops/mall-watchdog.pause`,
    pauseWarnHours: intVar('WATCHDOG_PAUSE_WARN_HOURS', DEFAULTS.pauseWarnHours),
    buildGraceSec: intVar('WATCHDOG_BUILD_GRACE_SEC', DEFAULTS.buildGraceSec),
    healthTimeoutMs: DEFAULTS.healthTimeoutMs,
    port: env.MALL_PORT || DEFAULTS.port,
    warnings,
  };
}

/** 健康檢查網址（#195 的 src/lib/health.ts）。 */
function healthUrl(port) {
  return `http://127.0.0.1:${port}/api/health`;
}

/**
 * 看門狗要執行的 pm2 引數（cwd 為專案根）。只啟動或重啟 mall；
 * 刻意不 resurrect、不 save：PM2 dump 與 health 專案共用，看門狗不能覆寫或還原它。
 * --only mall：ecosystem.config.cjs 內其他 app 不受影響。
 * @param {string} action
 * @returns {string[] | null} none／paused 回 null
 */
function pm2Args(action) {
  if (action === 'start') return ['start', 'ecosystem.config.cjs', '--only', 'mall', '--update-env'];
  if (action === 'restart') return ['restart', 'mall', '--update-env'];
  return null;
}

module.exports = { DEFAULTS, resolveConfig, healthUrl, pm2Args };
