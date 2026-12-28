import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquire, BuildBusy, withBuildLock } from '../scripts/lib/buildLock.mjs';
import { runStep } from '../scripts/lib/pcDeploy.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'lock-client-'));
const request = { holder: 'pc-deploy health', repo: 'health', sha: 'a'.repeat(40), limitMinutes: 40 };

test('withBuildLock records the build process, and frees the lock after success and failure', async () => {
  const d = dir(); const env = { BUILD_LOCK_FILE: join(d, 'lock') };
  let held;
  await withBuildLock(request, async (onStart) => {
    await runStep({ label: 'x', cmd: process.execPath, args: ['-e', ''], timeoutMs: 30000, onStart });
    held = JSON.parse(readFileSync(env.BUILD_LOCK_FILE, 'utf8'));
  }, { env });
  assert.equal(held.pids.length, 2);
  assert.ok(!existsSync(env.BUILD_LOCK_FILE));
  await assert.rejects(withBuildLock(request, async () => { throw new Error('build broke'); }, { env }), /build broke/);
  assert.ok(!existsSync(env.BUILD_LOCK_FILE));
  rmSync(d, { recursive: true, force: true });
});

test('withBuildLock never runs while another build holds the lock, and names the holder', async () => {
  const d = dir(); const env = { BUILD_LOCK_FILE: join(d, 'lock') };
  assert.ok(acquire(env.BUILD_LOCK_FILE, { ...request, holder: 'lane-7' }).ok);
  let ran = false;
  await assert.rejects(withBuildLock(request, async () => { ran = true; }, { env, waitMs: 30, pollMs: 5 }), (e) => e instanceof BuildBusy && /lane-7/.test(e.message));
  assert.equal(ran, false);
  assert.ok(existsSync(env.BUILD_LOCK_FILE));
  rmSync(d, { recursive: true, force: true });
});

test('pc-deploy takes the lock for its build commands and its dependency install', () => {
  const src = readFileSync(new URL('../scripts/deploy/pc-deploy.mjs', import.meta.url), 'utf8');
  assert.match(src, /await buildLocked\(40 \* appCfg\.build\.commands\.length/);
  assert.match(src, /await buildLocked\(40, \(onStart\) => runStep\(\{ label: 'deps npm ci/);
  assert.match(src, /'scripts\/lib\/buildLock\.mjs'/);
});
