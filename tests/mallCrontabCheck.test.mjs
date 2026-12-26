// The mall crontab host check names what has to be there instead of counting lines (the count "8" went stale). Marker lines: SA2, read on the host 12-26.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostCheckOk } from '../scripts/lib/pcDeploy.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = JSON.parse(readFileSync(join(root, 'scripts/deploy/apps/mall.json'), 'utf8')).host_checks.find((c) => c.label === 'mall crontab blocks and jobs');

const GOOD = [
  '# BEGIN mall watchdog (P-095 2026-11-21, owner-approved)',
  '*/5 * * * * bash ~/ops/mall-watchdog-v5.sh',
  '# END mall watchdog',
  '# BEGIN db-backup (Q1427, nightly)',
  '20 20 * * * bash ~/ops/db-backup.sh',
  '# END db-backup',
  '# BEGIN mall jobs (Q2803/Q2804)',
  '1 * * * * node job.mjs',
  '# END mall jobs',
  '5 * * * * node translate-news-titles.mjs',
  '9 * * * * node yourls-log-prune.mjs',
].join('\n');

/** Run the check with a fake crontab command; `null` = `crontab -l` itself fails. */
function run(crontab) {
  const fake = crontab === null ? 'crontab() { return 1; }' : `crontab() { cat <<'CRON'\n${crontab}\nCRON\n}`;
  const r = spawnSync('sh', ['-s'], { input: `${fake}\n${check.cmd}\n`, encoding: 'utf8' });
  return { ok: r.status === 0 && hostCheckOk(check, r.stdout), out: r.stdout };
}

test('all blocks and jobs there: passes, however many lines there are', () => {
  assert.ok(run(GOOD).ok, run(GOOD).out);
  assert.ok(run(`${GOOD}\n7 7 * * * node another-mall-job.mjs`).ok);
});

test('each missing block or job fails and is named', () => {
  for (const [name, gone] of [
    ['mall watchdog', '# BEGIN mall watchdog'],
    ['db-backup', '# BEGIN db-backup'],
    ['mall jobs', '# BEGIN mall jobs'],
    ['mall-watchdog-v5.sh', 'mall-watchdog-v5.sh'],
    ['translate-news-titles.mjs', 'translate-news-titles.mjs'],
    ['yourls-log-prune.mjs', 'yourls-log-prune.mjs'],
  ]) {
    const r = run(GOOD.split('\n').filter((l) => !l.includes(gone)).join('\n'));
    assert.ok(!r.ok, name);
    assert.ok(r.out.includes(name), `${name}: ${r.out}`);
  }
});

test('a commented-out job does not count, and an unreadable crontab fails', () => {
  assert.ok(!run(GOOD.replace('9 * * * * node yourls', '# 9 * * * * node yourls')).ok);
  assert.ok(!run(null).ok);
});
