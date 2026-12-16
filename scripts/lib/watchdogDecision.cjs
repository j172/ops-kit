// mall 看門狗的判斷規則（.scratch/vps-resilience/spec.md）。只做決定，不碰 PM2；狀態收集與執行在 scripts/mall-watchdog.mjs。
// 優先順序：暫停檔 > 部署鎖 > 剛部署寬限（BUILD_ID 太新）> 帳號記憶體 > PM2 缺席 > 健康檢查。
// 一律不 resurrect、不 save（PM2 dump 與 health 共用）。
const RSS_LIMIT_MB = 2200;
const HEALTH_FAILURES_TO_RESTART = 3;
const MAX_FAILED_STARTS = 3;
const RETRY_EVERY_ROUNDS = 10;
// 資料庫連續幾輪不可用才在紀錄裡警告（不重啟，重啟 mall 修不了資料庫）
const DEPENDENCY_WARN_ROUNDS = 3;
const DEFAULT_PAUSE_WARN_HOURS = 24;
const DEFAULT_BUILD_GRACE_SEC = 300;
const EMPTY_STATE = Object.freeze({ healthFailures: 0, failedStarts: 0 });

const count = (n) => (Number.isInteger(n) && n > 0 ? n : 0);

/**
 * 把 /api/health 的回應分類。只有 HTTP 200 算成功；
 * 503 且 body 恰為 src/lib/health.ts 的 {status:'error', db:'down'} 才是「依賴不可用」（app 活著、資料庫不通）；
 * 連線被拒、逾時、其他狀態碼、非預期的 5xx 或無法解析的 body 一律算 'fail'。
 * @param {{ status?: number, body?: string, error?: unknown }} res
 * @returns {'ok'|'fail'|'dependency-down'}
 */
function classifyHealth(res) {
  if (res.error || typeof res.status !== 'number') return 'fail';
  if (res.status === 200) return 'ok';
  if (res.status === 503) {
    try {
      const j = JSON.parse(res.body || '');
      if (j && j.status === 'error' && j.db === 'down') return 'dependency-down';
    } catch {
      // 不是 JSON（Next 的錯誤頁、代理的 503 頁）→ 當作 app 本身有問題
    }
  }
  return 'fail';
}

/**
 * @typedef {{
 *   paused: boolean,                 暫停檔存在
 *   lockHeld: boolean,               部署鎖被佔用
 *   buildAgeSec: number | null,      .next/BUILD_ID 距今秒數；檔案不存在為 null（視為沒有寬限）
 *   accountRssMb: number,
 *   pm2Alive: boolean,
 *   mallListed: boolean,
 *   health: 'ok'|'fail'|'dependency-down',  classifyHealth() 的結果；PM2 缺席時不會用到
 * }} Obs
 * @typedef {{ healthFailures: number, failedStarts: number, dependencyFailures?: number, pauseSince?: number, pauseWarned?: boolean }} State
 * @param {Obs} obs
 * @param {Partial<State> | null} prev 上一輪的狀態檔內容
 * @param {{ now?: number, rssLimitMb?: number, buildGraceSec?: number, pauseWarnHours?: number }} [opts] 設定與時間（毫秒）注入
 * @returns {{ action: 'none'|'start'|'restart'|'paused', reason: string, log: boolean, state: State }}
 */
function decide(obs, prev, opts = {}) {
  const now = opts.now ?? Date.now();
  const rssLimitMb = opts.rssLimitMb ?? RSS_LIMIT_MB;
  const buildGraceSec = opts.buildGraceSec ?? DEFAULT_BUILD_GRACE_SEC;
  const pauseWarnHours = opts.pauseWarnHours ?? DEFAULT_PAUSE_WARN_HOURS;
  const state = { healthFailures: count(prev?.healthFailures), failedStarts: count(prev?.failedStarts) };
  const dependencyFailures = count(prev?.dependencyFailures);
  // 暫停期間與寬限、部署鎖期間都保留原計數，解除後從原處繼續
  const keep = { ...state, ...(dependencyFailures ? { dependencyFailures } : {}) };
  const quiet = (reason) => ({ action: 'none', reason, log: true, state: keep });

  if (obs.paused) {
    const pauseSince = Number.isFinite(prev?.pauseSince) ? prev.pauseSince : now;
    const entering = !Number.isFinite(prev?.pauseSince);
    const hours = (now - pauseSince) / 3_600_000;
    const overdue = !entering && !prev?.pauseWarned && hours >= pauseWarnHours;
    const reason = overdue
      ? `暫停檔已存在超過 ${pauseWarnHours} 小時（${Math.floor(hours)} 小時），維護完成請移除暫停檔，否則 mall 掛了不會被拉起來`
      : entering
        ? '暫停檔存在，看門狗暫停所有動作（移除暫停檔即恢復）'
        : '暫停中';
    return { action: 'paused', reason, log: entering || overdue, state: { ...keep, pauseSince, ...(overdue || prev?.pauseWarned ? { pauseWarned: true } : {}) } };
  }
  // 暫停解除：pauseSince／pauseWarned 不帶入新狀態（keep 本來就沒有）

  if (obs.lockHeld) return { ...quiet('部署鎖被佔用，部署中不介入'), log: true };
  if (obs.buildAgeSec !== null && obs.buildAgeSec !== undefined && obs.buildAgeSec < buildGraceSec) {
    return { ...quiet(`剛部署（BUILD_ID ${Math.round(obs.buildAgeSec)} 秒前更新 < ${buildGraceSec} 秒），不介入`), log: false };
  }
  if (obs.accountRssMb >= rssLimitMb) {
    return quiet(`帳號記憶體 ${Math.round(obs.accountRssMb)} MB ≥ ${rssLimitMb} MB，不啟動以免擠爆共用主機`);
  }
  if (!obs.pm2Alive || !obs.mallListed) {
    const why = obs.pm2Alive ? 'PM2 清單沒有 mall' : 'PM2 主程序不在';
    if (state.failedStarts >= MAX_FAILED_STARTS) {
      // 12-16 事故：放棄狀態永不解除，之後真的全掛也不會再拉。放棄後每 RETRY_EVERY_ROUNDS 輪再試一次。
      const giveUpRounds = count(prev?.giveUpRounds) + 1;
      if (giveUpRounds >= RETRY_EVERY_ROUNDS) {
        return { action: 'start', reason: `${why}；放棄後已等 ${giveUpRounds} 輪，再試一次啟動 mall`, log: true, state: { healthFailures: 0, failedStarts: MAX_FAILED_STARTS } };
      }
      return { action: 'paused', reason: `${why}；已連續 ${state.failedStarts} 輪啟動未恢復，暫停自動啟動，每 ${RETRY_EVERY_ROUNDS} 輪重試一次`, log: giveUpRounds === 1, state: { ...state, giveUpRounds } };
    }
    return { action: 'start', reason: `${why}，只啟動 mall`, log: true, state: { healthFailures: 0, failedStarts: state.failedStarts + 1 } };
  }
  if (obs.health === 'ok') return { action: 'none', reason: '正常', log: false, state: { ...EMPTY_STATE } };
  if (obs.health === 'dependency-down') {
    const n = dependencyFailures + 1;
    return {
      action: 'none',
      reason: `依賴不可用（/api/health 回報資料庫不通，mall 程序有回應）連續 ${n} 輪，不重啟（重啟修不了資料庫）`,
      log: n >= DEPENDENCY_WARN_ROUNDS,
      state: { healthFailures: 0, failedStarts: state.failedStarts, dependencyFailures: n },
    };
  }
  const healthFailures = state.healthFailures + 1;
  if (healthFailures >= HEALTH_FAILURES_TO_RESTART) {
    return { action: 'restart', reason: `健康檢查連續 ${healthFailures} 次失敗，重啟 mall`, log: true, state: { ...state, healthFailures: 0 } };
  }
  return { action: 'none', reason: `健康檢查失敗 ${healthFailures} 次，連續 ${HEALTH_FAILURES_TO_RESTART} 次才重啟`, log: true, state: { ...state, healthFailures } };
}

module.exports = { decide, classifyHealth, EMPTY_STATE, RSS_LIMIT_MB, HEALTH_FAILURES_TO_RESTART, DEPENDENCY_WARN_ROUNDS };
