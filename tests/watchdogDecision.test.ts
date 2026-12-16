// mall 看門狗的判斷規則（scripts/lib/watchdogDecision.cjs，.scratch/vps-resilience/spec.md）。執行：npm run test:unit
// 2026-10-25 PM2 主程序在共用主機上被砍掉兩次，mall 一直停到有人發現才手動拉起來。
// 純函式測試：所有系統狀態（暫停檔、BUILD_ID 年齡、RSS、健康檢查結果）都由 obs 注入，不執行 pm2／curl。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decide, classifyHealth, EMPTY_STATE, RSS_LIMIT_MB, HEALTH_FAILURES_TO_RESTART } = require('../scripts/lib/watchdogDecision.cjs');

const healthy = { paused: false, lockHeld: false, buildAgeSec: 86_400, accountRssMb: 400, pm2Alive: true, mallListed: true, health: 'ok' };
const dead = { ...healthy, pm2Alive: false, mallListed: false, health: 'fail' };
const sick = { ...healthy, health: 'fail' };
const NOW = Date.UTC(2026, 10, 8, 12, 0, 0);
const HOUR = 3_600_000;
const opts = { now: NOW };

test('一切正常：不動，計數歸零', () => {
  const r = decide(healthy, { healthFailures: 1, failedStarts: 2, dependencyFailures: 3 });
  assert.equal(r.action, 'none');
  assert.equal(r.log, false);
  assert.deepEqual(r.state, EMPTY_STATE);
});

test('部署鎖被佔用：不動（不跟部署搶著啟動）', () => {
  const r = decide({ ...dead, lockHeld: true }, EMPTY_STATE);
  assert.equal(r.action, 'none');
  assert.match(r.reason, /鎖/);
});

test('帳號記憶體 ≥ 預設門檻 2200 MB：不動並記錄原因；2199 照常', () => {
  assert.equal(RSS_LIMIT_MB, 2200);
  const r = decide({ ...dead, accountRssMb: 2200 }, EMPTY_STATE);
  assert.equal(r.action, 'none');
  assert.match(r.reason, /2200/);
  assert.equal(decide({ ...dead, accountRssMb: 2199 }, EMPTY_STATE).action, 'start');
});

test('門檻可由 opts.rssLimitMb 覆寫（來自 WATCHDOG_RSS_LIMIT_MB）', () => {
  const hot = { ...dead, accountRssMb: 1500 };
  assert.equal(decide(hot, EMPTY_STATE).action, 'start');
  const r = decide(hot, EMPTY_STATE, { rssLimitMb: 1000 });
  assert.equal(r.action, 'none');
  assert.match(r.reason, /1000/);
});

test('PM2 主程序不在：只啟動 mall', () => {
  const r = decide(dead, EMPTY_STATE);
  assert.equal(r.action, 'start');
  assert.equal(r.state.failedStarts, 1);
});

test('PM2 在但清單沒有 mall：啟動 mall', () => {
  assert.equal(decide({ ...sick, mallListed: false }, EMPTY_STATE).action, 'start');
});

test('連續 3 輪啟動都沒恢復：暫停自動啟動', () => {
  let state = EMPTY_STATE;
  const actions: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = decide(dead, state);
    actions.push(r.action);
    state = r.state;
  }
  assert.deepEqual(actions, ['start', 'start', 'start', 'paused', 'paused']);
});

test('放棄後每 10 輪重試一次啟動（12-16 事故：放棄狀態不可永久）', () => {
  let state = EMPTY_STATE;
  const actions: string[] = [];
  for (let i = 0; i < 25; i++) {
    const r = decide(dead, state);
    actions.push(r.action);
    state = r.state;
  }
  const starts = actions.map((a, i) => (a === 'start' ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(starts, [0, 1, 2, 12, 22]);
  assert.equal(actions[3], 'paused');
});

test('健康檢查連續 3 次失敗才重啟並歸零', () => {
  assert.equal(HEALTH_FAILURES_TO_RESTART, 3);
  const first = decide(sick, EMPTY_STATE);
  assert.equal(first.action, 'none');
  assert.equal(first.state.healthFailures, 1);
  const second = decide(sick, first.state);
  assert.equal(second.action, 'none');
  assert.equal(second.state.healthFailures, 2);
  const third = decide(sick, second.state);
  assert.equal(third.action, 'restart');
  assert.equal(third.state.healthFailures, 0);
});

test('健康檢查成功一次就歸零，不累計中斷前的失敗', () => {
  let state = decide(sick, EMPTY_STATE).state;
  state = decide(sick, state).state;
  state = decide(healthy, state).state;
  assert.equal(decide(sick, state).action, 'none');
});

test('優先順序：暫停 > 鎖 > 剛部署寬限 > 記憶體 > PM2 缺席 > 健康檢查', () => {
  const prev = { healthFailures: 5, failedStarts: 0 };
  const all = { ...dead, paused: true, lockHeld: true, buildAgeSec: 10, accountRssMb: 9000 };
  assert.match(decide(all, prev, opts).reason, /暫停/);
  assert.match(decide({ ...all, paused: false }, prev).reason, /鎖/);
  assert.match(decide({ ...all, paused: false, lockHeld: false }, prev).reason, /剛部署/);
  assert.match(decide({ ...all, paused: false, lockHeld: false, buildAgeSec: 9999 }, prev).reason, /2200/);
  assert.equal(decide({ ...all, paused: false, lockHeld: false, buildAgeSec: 9999, accountRssMb: 300 }, prev).action, 'start');
  assert.equal(decide(sick, prev).action, 'restart');
});

test('狀態檔壞掉或缺欄位時當作全新狀態；舊狀態檔（沒有新欄位）可沿用', () => {
  assert.equal(decide(sick, null).state.healthFailures, 1);
  assert.equal(decide(sick, { healthFailures: 'x' }).state.healthFailures, 1);
  assert.equal(decide(sick, { healthFailures: 1, failedStarts: 0 }).state.healthFailures, 2);
});

test('暫停：優先序最高，連部署鎖、RSS、PM2 缺席都不如它；結果是 paused、不是 start／restart', () => {
  const r = decide({ ...dead, paused: true, lockHeld: true, accountRssMb: 99_999 }, EMPTY_STATE, opts);
  assert.equal(r.action, 'paused');
  assert.match(r.reason, /暫停/);
});

test('暫停不改變失敗計數，暫停解除後從原計數繼續', () => {
  const prev = { healthFailures: 2, failedStarts: 1, dependencyFailures: 4 };
  const r = decide({ ...sick, paused: true }, prev, opts);
  assert.equal(r.state.healthFailures, 2);
  assert.equal(r.state.failedStarts, 1);
  assert.equal(r.state.dependencyFailures, 4);
  const after = decide(sick, r.state, { now: NOW + HOUR });
  assert.equal(after.action, 'restart');
});

test('暫停紀錄：進入暫停記一行，之後不洗版；超過 24 小時警告只一次', () => {
  const p = { ...healthy, paused: true };
  const first = decide(p, EMPTY_STATE, opts);
  assert.equal(first.log, true);
  assert.equal(first.state.pauseSince, NOW);
  const mid = decide(p, first.state, { now: NOW + 23 * HOUR });
  assert.equal(mid.log, false);
  const warn = decide(p, mid.state, { now: NOW + 24 * HOUR });
  assert.equal(warn.log, true);
  assert.match(warn.reason, /24/);
  const again = decide(p, warn.state, { now: NOW + 30 * HOUR });
  assert.equal(again.log, false);
  assert.equal(again.state.pauseSince, NOW);
});

test('WATCHDOG_PAUSE_WARN_HOURS 可調；暫停解除後 pauseSince 清掉', () => {
  const p = { ...healthy, paused: true };
  const s1 = decide(p, EMPTY_STATE, opts).state;
  assert.equal(decide(p, s1, { now: NOW + 2 * HOUR, pauseWarnHours: 2 }).log, true);
  const resumed = decide(healthy, s1, { now: NOW + HOUR });
  assert.equal(resumed.state.pauseSince, undefined);
  assert.equal(resumed.action, 'none');
});

test('BUILD_ID 寬限邊界：299 秒不介入、300 與 301 秒照常判斷；寬限期間不動計數', () => {
  const prev = { healthFailures: 1, failedStarts: 1 };
  const fresh = decide({ ...dead, buildAgeSec: 299 }, prev);
  assert.equal(fresh.action, 'none');
  assert.match(fresh.reason, /剛部署/);
  assert.deepEqual({ h: fresh.state.healthFailures, s: fresh.state.failedStarts }, { h: 1, s: 1 });
  assert.equal(decide({ ...dead, buildAgeSec: 300 }, EMPTY_STATE).action, 'start');
  assert.equal(decide({ ...dead, buildAgeSec: 301 }, EMPTY_STATE).action, 'start');
});

test('寬限秒數可由 opts.buildGraceSec 調整；buildAgeSec 為 null（無 BUILD_ID）視為沒有寬限', () => {
  assert.equal(decide({ ...dead, buildAgeSec: 100 }, EMPTY_STATE, { buildGraceSec: 60 }).action, 'start');
  assert.equal(decide({ ...dead, buildAgeSec: null }, EMPTY_STATE).action, 'start');
});

test('依賴不可用（DB 掛了但 app 活著）：不重啟，另計數器，連續 3 輪才警告', () => {
  const dep = { ...healthy, health: 'dependency-down' };
  let state: Record<string, unknown> = { healthFailures: 2, failedStarts: 0 };
  const logs: boolean[] = [];
  for (let i = 0; i < 4; i++) {
    const r = decide(dep, state, opts);
    assert.equal(r.action, 'none');
    assert.equal(r.state.healthFailures, 0);
    logs.push(r.log);
    state = r.state;
  }
  assert.equal(state.dependencyFailures, 4);
  assert.deepEqual(logs, [false, false, true, true]);
  assert.match(decide(dep, state, opts).reason, /依賴|資料庫/);
  assert.deepEqual(decide(healthy, state, opts).state, EMPTY_STATE);
});

test('classifyHealth：只有 200 算成功；503 且 body 為 {status:error,db:down} 才是依賴不可用', () => {
  assert.equal(classifyHealth({ status: 200, body: '{"status":"ok","db":"up"}' }), 'ok');
  assert.equal(classifyHealth({ status: 200, body: 'garbage' }), 'ok');
  assert.equal(classifyHealth({ status: 503, body: '{"status":"error","db":"down","time":"x"}' }), 'dependency-down');
  assert.equal(classifyHealth({ status: 503, body: '<html>Service Unavailable</html>' }), 'fail');
  assert.equal(classifyHealth({ status: 503, body: '' }), 'fail');
  assert.equal(classifyHealth({ status: 500, body: '{"status":"error","db":"down"}' }), 'fail');
  assert.equal(classifyHealth({ status: 404, body: '' }), 'fail');
  assert.equal(classifyHealth({ error: new Error('ECONNREFUSED') }), 'fail');
  assert.equal(classifyHealth({ error: new Error('timeout') }), 'fail');
});
