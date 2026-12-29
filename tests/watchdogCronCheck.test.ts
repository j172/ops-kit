// Q425：部署後檢查 mall 看門狗 v5 的 cron 還在（scripts/lib/check-watchdog-cron.sh，由 deploy-remote.sh 呼叫）。執行：npm run test:unit
// 行為測試用假的 crontab 與假的 telegram.cjs（記錄參數）；依賴 bash，Windows 上略過（Linux 照常執行）。
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const SCRIPT = join(root, 'scripts/lib/check-watchdog-cron.sh').split('\\').join('/');
const POSIX_ONLY_SKIP = process.platform === 'win32' && !process.env.FORCE_POSIX_TESTS ? 'POSIX-only：需要 bash 與 POSIX 路徑，Windows 不適用（由 Linux 驗證）' : false;
const test = (name: string, fn: () => void) => nodeTest(name, { skip: POSIX_ONLY_SKIP }, fn);

const BLOCK = '# BEGIN mall watchdog (P-095 2026-11-21, owner-approved; pause: touch ~/ops/mall-watchdog.pause)\n* * * * * bash $HOME/ops/mall-watchdog-v5.sh >/dev/null 2>&1\n# END mall watchdog\n';
const SECRET = 'SENTINEL-TOKEN-123456';

function posix(p: string) { return p.split('\\').join('/'); }

function run(crontab: string | null) {
  const d = mkdtempSync(join(tmpdir(), 'wdcron-'));
  const app = join(d, 'app');
  spawnSync('mkdir', ['-p', join(app, 'scripts/ops/notify')]);
  writeFileSync(join(app, '.env'), `TELEGRAM_BOT_TOKEN=${SECRET}\nTELEGRAM_CHAT_ID=999\n`);
  const calls = join(d, 'calls.log');
  // 假 telegram.cjs：把事件、key 與是否有金鑰環境變數寫進檔案（不寫金鑰值）
  writeFileSync(join(app, 'scripts/ops/notify/telegram.cjs'),
    `require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2, 4), tokenSet: !!process.env.TELEGRAM_BOT_TOKEN, chatSet: !!process.env.TELEGRAM_CHAT_ID }) + '\\n');\n`);
  const bin = join(d, 'crontab-fake');
  writeFileSync(bin, crontab === null ? '#!/usr/bin/env bash\nexit 1\n' : `#!/usr/bin/env bash\ncat <<'EOF'\n${crontab}EOF\n`);
  chmodSync(bin, 0o755);
  const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: { ...process.env, APP_DIR: posix(app), CRONTAB_BIN: posix(bin) } });
  const log = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { r, log };
}

test('cron 區塊與 v5 排程行都在：結束碼 0、不發通知', () => {
  const { r, log } = run(`MAILTO=""\n${BLOCK}`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /watchdog cron OK/);
  assert.equal(log.length, 0);
});

test('crontab 沒有 mall 看門狗區塊：醒目 ERROR、發 watchdog-missing（key mall）、結束碼 2、金鑰不外洩', () => {
  const { r, log } = run('# BEGIN health\n*/5 * * * * bash $HOME/health.sh\n# END health\n');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ERROR: mall 看門狗 v5 的 cron 不見了/);
  assert.equal(log.length, 1);
  assert.deepEqual(log[0].argv, ['watchdog-missing', 'mall']);
  assert.equal(log[0].tokenSet && log[0].chatSet, true, '金鑰要從 .env 讀進通知行程的環境變數');
  assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), '金鑰不可出現在輸出');
});

test('有 BEGIN 標記但 v5 排程行被註解掉：視為缺失', () => {
  const { r, log } = run('# BEGIN mall watchdog\n# * * * * * bash $HOME/ops/mall-watchdog-v5.sh\n# END mall watchdog\n');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /未註解的 mall-watchdog-v5\.sh 排程行/);
  assert.equal(log.length, 1);
});

test('有 v5 排程行但沒有 BEGIN 標記：視為缺失', () => {
  const { r } = run('* * * * * bash $HOME/ops/mall-watchdog-v5.sh\n');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /BEGIN mall watchdog/);
});

test('crontab 指令失敗（沒有 crontab）：視為缺失、結束碼 2', () => {
  const { r, log } = run(null);
  assert.equal(r.status, 2);
  assert.equal(log.length, 1);
});
