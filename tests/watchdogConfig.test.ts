// mall 看門狗的設定解析與 pm2 指令建構（scripts/lib/watchdogConfig.cjs）。純函式，不執行 pm2／curl。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { resolveConfig, pm2Args, healthUrl, DEFAULTS } = require('../scripts/lib/watchdogConfig.cjs');

const HOME = '/home/u';

test('預設值：RSS 2200、暫停檔 $HOME/ops/mall-watchdog.pause、警告 24 小時、寬限 300 秒、逾時 30 秒、埠 3300', () => {
  const c = resolveConfig({}, HOME);
  assert.equal(c.rssLimitMb, 2200);
  assert.equal(c.pauseFile, '/home/u/ops/mall-watchdog.pause');
  assert.equal(c.pauseWarnHours, 24);
  assert.equal(c.buildGraceSec, 300);
  assert.equal(c.healthTimeoutMs, 30_000);
  assert.equal(c.port, '3300');
  assert.deepEqual(c.warnings, []);
  assert.equal(DEFAULTS.rssLimitMb, 2200);
});

test('環境變數覆寫', () => {
  const c = resolveConfig(
    { WATCHDOG_RSS_LIMIT_MB: '1800', WATCHDOG_PAUSE_FILE: '/x/p', WATCHDOG_PAUSE_WARN_HOURS: '6', WATCHDOG_BUILD_GRACE_SEC: '120', MALL_PORT: '4000' },
    HOME,
  );
  assert.deepEqual(
    { r: c.rssLimitMb, p: c.pauseFile, w: c.pauseWarnHours, b: c.buildGraceSec, port: c.port },
    { r: 1800, p: '/x/p', w: 6, b: 120, port: '4000' },
  );
  assert.deepEqual(c.warnings, []);
});

test('無效值（非正整數）退回預設並記一行警告', () => {
  for (const bad of ['abc', '0', '-5', '12.5', ' ', '1e3', '700MB']) {
    const c = resolveConfig({ WATCHDOG_RSS_LIMIT_MB: bad }, HOME);
    assert.equal(c.rssLimitMb, 2200, bad);
    assert.equal(c.warnings.length, 1, bad);
    assert.match(c.warnings[0], /WATCHDOG_RSS_LIMIT_MB/);
  }
  const c = resolveConfig({ WATCHDOG_BUILD_GRACE_SEC: 'x', WATCHDOG_PAUSE_WARN_HOURS: '0' }, HOME);
  assert.equal(c.warnings.length, 2);
  assert.equal(c.buildGraceSec, 300);
  assert.equal(c.pauseWarnHours, 24);
});

test('空字串視為未設定（不警告）', () => {
  const c = resolveConfig({ WATCHDOG_PAUSE_FILE: '', WATCHDOG_RSS_LIMIT_MB: '' }, HOME);
  assert.equal(c.pauseFile, '/home/u/ops/mall-watchdog.pause');
  assert.equal(c.rssLimitMb, 2200);
  assert.deepEqual(c.warnings, []);
});

test('健康檢查網址：127.0.0.1:埠/api/health', () => {
  assert.equal(healthUrl('3300'), 'http://127.0.0.1:3300/api/health');
});

test('pm2 指令：start 帶 --only mall 與 --update-env；restart 只重啟 mall；絕不 resurrect／save', () => {
  assert.deepEqual(pm2Args('start'), ['start', 'ecosystem.config.cjs', '--only', 'mall', '--update-env']);
  assert.deepEqual(pm2Args('restart'), ['restart', 'mall', '--update-env']);
  assert.equal(pm2Args('none'), null);
  assert.equal(pm2Args('paused'), null);
  for (const a of ['start', 'restart']) {
    assert.doesNotMatch(pm2Args(a).join(' '), /resurrect|save|startup|kill/);
  }
});

test('入口腳本註解的 cron 行為 3-58/5，且不再寫 */5', () => {
  const sh = readFileSync(new URL('../scripts/mall-watchdog.sh', import.meta.url), 'utf8');
  assert.match(sh, /3-58\/5 \* \* \* \* bash \$HOME\/mall_app\/scripts\/mall-watchdog\.sh/);
  assert.doesNotMatch(sh, /^#\s+\*\/5/m);
});
