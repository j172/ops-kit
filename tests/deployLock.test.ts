// mall／health 共用的部署互斥鎖（scripts/lib/deployLock.cjs，.scratch/vps-resilience/spec.md）。執行：npm run test:unit
// 2026-10-25 mall 部署 #52 與 health 部署撞在同一段時間，共用的 1 GB 記憶體被吃光、匯入被 OOM 砍掉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { acquireLock, releaseLock, readLock, activeLock, STALE_MS } = require('../scripts/lib/deployLock.cjs');
const cli = path.resolve(import.meta.dirname, '../scripts/lib/deployLock.cjs');
const run = promisify(execFile);

function tmpLock() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-lock-')), '.deploy-lock');
}

const T0 = Date.parse('2026-10-26T03:00:00Z');

test('沒有鎖時取得成功，鎖檔記下持有者、開始時間與預計結束時間', () => {
  const file = tmpLock();
  const r = acquireLock(file, { owner: 'mall', id: 'run-1', now: T0, expectedMinutes: 20 });
  assert.equal(r.ok, true);
  const lock = readLock(file);
  assert.equal(lock.owner, 'mall');
  assert.equal(lock.id, 'run-1');
  assert.equal(lock.startedAt, '2026-10-26T03:00:00.000Z');
  assert.equal(lock.expectedEndAt, '2026-10-26T03:20:00.000Z');
});

test('他人持有且未逾時：拒絕並回報持有者', () => {
  const file = tmpLock();
  acquireLock(file, { owner: 'health', id: 'h-1', now: T0 });
  const r = acquireLock(file, { owner: 'mall', id: 'run-1', now: T0 + 30 * 60_000 });
  assert.equal(r.ok, false);
  assert.equal(r.holder.owner, 'health');
  assert.equal(readLock(file).owner, 'health', '被拒絕時不能動到對方的鎖');
});

test('持有超過 60 分鐘視為逾時，可以接管', () => {
  const file = tmpLock();
  acquireLock(file, { owner: 'health', id: 'h-1', now: T0 });
  const r = acquireLock(file, { owner: 'mall', id: 'run-1', now: T0 + STALE_MS + 1 });
  assert.equal(r.ok, true);
  assert.equal(r.takeover?.owner, 'health');
  assert.equal(readLock(file).owner, 'mall');
});

test('takeover: false（--no-takeover）遇到逾時的鎖也不接管', async () => {
  const file = tmpLock();
  acquireLock(file, { owner: 'mall', id: 'run-1', now: T0 });
  const r = acquireLock(file, { owner: 'health', id: 'h-1', now: T0 + STALE_MS + 1, takeover: false });
  assert.equal(r.ok, false);
  assert.equal(readLock(file).owner, 'mall');
  const cliRun = await run(process.execPath, [cli, 'acquire', 'health', 'h-2', '15', '--no-takeover'], {
    env: { ...process.env, DEPLOY_LOCK_FILE: file },
  }).then(() => 0, (e) => e.code);
  assert.equal(cliRun, 3, 'CLI 的 --no-takeover 也要拒絕（鎖仍是 mall 的，雖然實際時間下已逾時）');
});

test('同一個持有者同一個 id 重複取得視為已持有（CI 取得後部署腳本再確認一次）', () => {
  const file = tmpLock();
  acquireLock(file, { owner: 'mall', id: 'run-1', now: T0 });
  assert.equal(acquireLock(file, { owner: 'mall', id: 'run-1', now: T0 + 60_000 }).ok, true);
  assert.equal(acquireLock(file, { owner: 'mall', id: 'run-2', now: T0 + 60_000 }).ok, false, '同一方不同次部署也要排隊');
});

test('只能釋放自己持有的鎖', () => {
  const file = tmpLock();
  acquireLock(file, { owner: 'health', id: 'h-1', now: T0 });
  assert.equal(releaseLock(file, { owner: 'mall', id: 'run-1' }), false);
  assert.equal(readLock(file).owner, 'health');
  assert.equal(releaseLock(file, { owner: 'health', id: 'h-1' }), true);
  assert.equal(readLock(file), null);
});

test('activeLock：逾時的鎖不算佔用（看門狗不會被遺留的鎖永久擋住）', () => {
  const file = tmpLock();
  assert.equal(activeLock(file, T0), null);
  acquireLock(file, { owner: 'health', id: 'h-1', now: T0 });
  assert.equal(activeLock(file, T0 + 60_000)?.owner, 'health');
  assert.equal(activeLock(file, T0 + STALE_MS + 1), null);
});

test('兩方同時取得，只有一方成功（CLI，兩個行程並行）', async () => {
  const file = tmpLock();
  const attempt = (owner: string) =>
    run(process.execPath, [cli, 'acquire', owner, `${owner}-1`], { env: { ...process.env, DEPLOY_LOCK_FILE: file } }).then(
      () => 'ok',
      (e) => (e.code === 3 ? 'held' : `error ${e.code}`),
    );
  const results = await Promise.all([attempt('mall'), attempt('health')]);
  assert.deepEqual(results.sort(), ['held', 'ok']);
});

test('CLI 可從標準輸入執行（CI 在檔案同步前還沒有這支模組可用）', async () => {
  const file = tmpLock();
  const child = execFile(process.execPath, ['-', 'acquire', 'mall', 'run-9'], { env: { ...process.env, DEPLOY_LOCK_FILE: file } });
  child.stdin!.end(fs.readFileSync(cli));
  await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(child.exitCode, 0);
  assert.equal(readLock(file).id, 'run-9');
});
