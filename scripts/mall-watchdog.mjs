// mall 看門狗：由 crontab 每 5 分鐘（3-58/5）經 scripts/mall-watchdog.sh 執行（.scratch/vps-resilience/spec.md）。
// 只收集狀態、交給 scripts/lib/watchdogDecision.cjs 決定、照做並記錄；判斷規則全在那支純函式裡，設定解析在 watchdogConfig.cjs。
// PM2 主程序不在時不能先跑 pm2 指令查清單（會順手生出新的主程序），所以先看 pm2.pid。
// 只會啟動或重啟 mall（pm2 引數見 watchdogConfig.cjs 的 pm2Args）；不 resurrect、不 save（PM2 dump 與 health 共用）。
//
// 旗標（供切換 cron 前驗證）：
//   --dry-run            只印出收集到的狀態、decide 結果與將執行的 pm2 指令；不執行、不寫狀態檔、不寫紀錄檔。
//   --obs '<json>'       （僅 --dry-run）用注入的 obs 取代實際收集，可在沒有 /proc 與 pm2 的機器（Windows）測試決策。
//   --state '<json>'     （僅 --dry-run）用注入的上一輪狀態取代 .watchdog-state.json。
//   --now <ms>           （僅 --dry-run）指定「現在」的毫秒時間戳。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decide, classifyHealth } = require('./lib/watchdogDecision.cjs');
const { resolveConfig, healthUrl, pm2Args } = require('./lib/watchdogConfig.cjs');
const { activeLock } = require('./lib/deployLock.cjs');

const ROOT = path.resolve(import.meta.dirname, '..');
const STATE_FILE = path.join(ROOT, '.watchdog-state.json');
const LOG_FILE = path.join(ROOT, 'logs', 'watchdog.log');
const BUILD_ID_FILE = path.join(ROOT, '.next', 'BUILD_ID');
const LOG_MAX_BYTES = 1024 * 1024;
const PM2_HOME = process.env.PM2_HOME || path.join(process.env.HOME || '', '.pm2-mall'); // 2026-11-11 mall 獨立 daemon
process.env.PM2_HOME = PM2_HOME;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const flagValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dryRun = flag('--dry-run');
const cfg = resolveConfig(process.env, process.env.HOME || '');

const alive = (pid) => Number.isInteger(pid) && pid > 0 && fs.existsSync(`/proc/${pid}`);

function pm2DaemonAlive() {
  try {
    return alive(Number(fs.readFileSync(path.join(PM2_HOME, 'pm2.pid'), 'utf8').trim()));
  } catch {
    return false;
  }
}

function mallListed() {
  try {
    const list = JSON.parse(execFileSync('pm2', ['jlist'], { encoding: 'utf8', timeout: 30_000 }));
    return list.some((p) => p.name === 'mall');
  } catch {
    return false;
  }
}

// 帳號內所有行程的 RSS 總和（CageFS 下 /proc 只看得到自己帳號的行程）。僅限 Linux。
function accountRssMb() {
  const uid = process.getuid?.();
  let kb = 0;
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const status = fs.readFileSync(`/proc/${d}/status`, 'utf8');
      if (uid !== undefined && Number(status.match(/^Uid:\s+(\d+)/m)?.[1]) !== uid) continue;
      kb += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0);
    } catch {
      // 行程剛結束
    }
  }
  return kb / 1024;
}

// 打 /api/health；逾時 30 秒（與舊 VPS 簡化版的 curl -m 30 一致）。成功＝HTTP 200，分類見 classifyHealth。
async function checkHealth() {
  try {
    const res = await fetch(healthUrl(cfg.port), { signal: AbortSignal.timeout(cfg.healthTimeoutMs), redirect: 'manual' });
    return classifyHealth({ status: res.status, body: await res.text() });
  } catch (error) {
    return classifyHealth({ error });
  }
}

function buildAgeSec(nowMs) {
  try {
    return Math.max(0, (nowMs - fs.statSync(BUILD_ID_FILE).mtimeMs) / 1000);
  } catch {
    return null;
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function log(line) {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  try {
    if (fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {
    // 還沒有紀錄檔
  }
  fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
}

// 暫停時只看暫停檔，不查 PM2／RSS／健康檢查（暫停期間不做任何事）
async function collect(nowMs, notes) {
  const paused = fs.existsSync(cfg.pauseFile);
  const age = buildAgeSec(nowMs);
  if (age === null) notes.push(`找不到 ${BUILD_ID_FILE}，視為沒有剛部署寬限`);
  const base = { paused, lockHeld: Boolean(activeLock()), buildAgeSec: age };
  if (paused) return { ...base, accountRssMb: 0, pm2Alive: true, mallListed: true, health: 'ok' };
  const pm2Alive = pm2DaemonAlive();
  const listed = pm2Alive && mallListed();
  return { ...base, accountRssMb: accountRssMb(), pm2Alive, mallListed: listed, health: listed ? await checkHealth() : 'fail' };
}

const notes = [...cfg.warnings];
const nowMs = dryRun && flagValue('--now') ? Number(flagValue('--now')) : Date.now();
let obs;
if (dryRun && flagValue('--obs')) {
  obs = JSON.parse(flagValue('--obs'));
} else {
  try {
    obs = await collect(nowMs, notes);
  } catch (err) {
    if (!dryRun) throw err;
    notes.push(`收集失敗（${err.message}）；此機器可能不是 Linux／沒有 /proc 或 pm2，請改用 --obs 注入`);
  }
}
const prev = dryRun && flagValue('--state') ? JSON.parse(flagValue('--state')) : readState();
const decideOpts = { now: nowMs, rssLimitMb: cfg.rssLimitMb, buildGraceSec: cfg.buildGraceSec, pauseWarnHours: cfg.pauseWarnHours };

if (dryRun) {
  const result = obs ? decide(obs, prev, decideOpts) : null;
  const args = result ? pm2Args(result.action) : null;
  console.log(
    JSON.stringify(
      {
        dryRun: true,
        config: { ...cfg, healthUrl: healthUrl(cfg.port) },
        notes,
        obs,
        prevState: prev,
        decision: result,
        wouldRun: args ? `pm2 ${args.join(' ')}` : null,
        wouldLog: result?.log ? `${result.action} — ${result.reason}` : null,
        note: '--dry-run：未執行 pm2、未寫狀態檔、未寫紀錄檔',
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

for (const w of notes) log(`警告 ${w}`);
const { action, reason, state, log: shouldLog } = decide(obs, prev, decideOpts);
fs.writeFileSync(STATE_FILE, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }));

if (shouldLog) log(`${action} — ${reason} ${JSON.stringify({ ...obs, accountRssMb: Math.round(obs.accountRssMb) })}`);
const args = pm2Args(action);
if (args) {
  try {
    execFileSync('pm2', args, { cwd: ROOT, stdio: 'ignore', timeout: 120_000 });
  } catch (err) {
    log(`${action} 失敗：${err.message}`);
    process.exitCode = 1;
  }
}
