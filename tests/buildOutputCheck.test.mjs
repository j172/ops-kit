// pc-deploy runs the checkout's scripts/ops/check-build-output.mjs before the sync. Plain node:test, throwaway trees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runOutputCheck, OUTPUT_CHECK } from '../scripts/lib/pcDeploy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function run(script, opts = {}) {
  const tree = mkdtempSync(join(tmpdir(), 'outcheck-'));
  const lines = [];
  try {
    if (script !== null) { mkdirSync(join(tree, 'scripts/ops'), { recursive: true }); writeFileSync(join(tree, OUTPUT_CHECK), script); }
    const r = await runOutputCheck({ tree, log: (m) => lines.push(m), ...opts });
    return { ...r, tree, log: lines.join('\n') };
  } finally { rmSync(tree, { recursive: true, force: true }); }
}

test('a tree without the script is let through and says so', async () => {
  const r = await run(null);
  assert.equal(r.result, 'skipped');
  assert.match(r.log, /build-output check skipped/);
});

test('the script gets the tree as its argument; exit 0 with the ok line passes', async () => {
  const r = await run('if (process.argv[2] !== process.cwd()) { console.error(process.argv[2], process.cwd()); process.exit(1); } console.log("check-build-output: ok");');
  assert.equal(r.result, 'ok', r.detail);
});

test('exit 0 without the ok line is refused: the script checked nothing', async () => {
  for (const script of ['', 'console.log("done");', 'console.log("check-build-output: okay");']) {
    const r = await run(script);
    assert.equal(r.result, 'failed', script);
    assert.match(r.detail, /exited 0 without the line/);
  }
  assert.equal((await run('', { dry: true })).result, 'warning');
});

test('exit 1 refuses the tree and carries the reason on one line', async () => {
  const r = await run("console.error('route-cache holds 2 file(s)'); console.error('second line'); process.exit(1);");
  assert.equal(r.result, 'failed');
  assert.match(r.detail, /route-cache holds 2 file\(s\) \| second line/);
});

test('a script that crashes refuses the tree', async () => {
  const r = await run('throw new Error("boom");');
  assert.equal(r.result, 'failed');
  assert.match(r.detail, /boom/);
});

test('a dry run only warns', async () => {
  const r = await run('process.exit(1);', { dry: true });
  assert.equal(r.result, 'warning');
});

test('pc-deploy runs the check after the build and before the build-only stop, the review and the lock', () => {
  const src = readFileSync(join(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8');
  const at = src.indexOf('await runOutputCheck(');
  assert.ok(at > src.indexOf("log('build skipped')"));
  for (const later of ["flag('build-only')) { summary.ms", 'if (appCfg.release_review &&', "sshRun('lock'", "label: 'relsync'"]) assert.ok(src.indexOf(later) > at, later);
});
