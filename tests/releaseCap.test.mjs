// Tests for scripts/lib/releaseCap.mjs (Q3826). Plain node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkReleaseCap, readReleases, recordRelease, releaseLogFile, urgentReason, LOG_HEADER } from '../scripts/lib/releaseCap.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2027-01-03T12:00:00Z'); // 20:00 Taipei
const CAP = { per_day: 3, gap_minutes: 60 };
const start = '2027-01-01T00:00:00.000Z [ops-kit] ' + LOG_HEADER + '\n';
const newLog = (text = start) => { const f = join(mkdtempSync(join(tmpdir(), 'cap-')), 'pc-deploy.log'); writeFileSync(f, text); return f; };
const at = (hoursAgo) => NOW - hoursAgo * 3600000;
const run = (f, id, hoursAgo, { app = 'mall', end = 'switched', urgent } = {}) => {
  recordRelease(f, app, 'switching', { id, urgent }, at(hoursAgo));
  if (end) recordRelease(f, app, end, { id }, at(hoursAgo));
};
const check = (f, extra = {}) => checkReleaseCap({ file: f, app: 'mall', cap: CAP, now: NOW, ...extra });

test('counts switched and unfinished runs of this app on the Taipei day', () => {
  const f = newLog();
  run(f, 'y', 21); // 23:00 Taipei the day before
  run(f, 'a', 5);
  run(f, 'b', 4, { end: null }); // the client died: counted
  run(f, 'c', 3, { end: 'not-switched' });
  run(f, 'd', 2, { app: 'health' });
  run(f, 'e', 1.5, { urgent: 'site down' });
  assert.deepEqual(readReleases(readFileSync(f, 'utf8'), 'mall', NOW), { count: 2, last: at(4) });
  assert.equal(check(f).ok, true);
  run(f, 'g', 1.2);
  assert.match(check(f).message, /3 releases of mall today \(Taipei\), limit 3/);
  assert.equal(check(f).ok, false);
});

test('gap: under 60 minutes stops, also across midnight; 60 passes', () => {
  const f = newLog();
  run(f, 'a', 0.5);
  assert.match(check(f).message, /30 min ago, at least 60/);
  assert.equal(check(f, { now: NOW + 30 * 60000 }).ok, true);
  const midnight = Date.parse('2027-01-03T16:10:00Z'); // 00:10 Taipei
  const g = newLog();
  recordRelease(g, 'mall', 'switching', { id: 'm' }, midnight - 20 * 60000);
  assert.equal(check(g, { now: midnight }).ok, false);
});

test('a log that is missing, unreadable or never started stops; it is never read as zero', () => {
  assert.equal(check(join(tmpdir(), 'no-such-dir-cap', 'x.log')).ok, false);
  assert.equal(check(tmpdir()).ok, false);
  const r = check(newLog('2027-01-03T00:00:00.000Z [mall] config ok\n'));
  assert.equal(r.ok, false);
  assert.match(r.message, /release-log start/);
  // the client logs that message; the next run must still stop
  const again = newLog('2027-01-03T00:00:00.000Z [mall] FAILED: ' + r.message + '\n');
  assert.equal(check(again).ok, false);
});

test('a missing or broken release_cap stops', () => {
  for (const cap of [undefined, {}, { per_day: 0, gap_minutes: 60 }, { per_day: 6 }, { per_day: '6', gap_minutes: 60 }]) {
    assert.equal(check(newLog(), { cap }).ok, false, JSON.stringify(cap));
  }
});

test('only an urgent reason passes, and the text is logged', () => {
  const f = newLog();
  run(f, 'a', 0.1);
  const r = check(f, { urgentReason: 'front page 500' });
  assert.equal(r.ok, true);
  assert.match(r.message, /front page 500/);
  assert.equal(urgentReason(['--urgent']), undefined);
  assert.equal(urgentReason(['--urgent-reason']), null);
  assert.equal(urgentReason(['--urgent-reason', '--dry']), null);
  assert.equal(urgentReason(['--urgent-reason', 'no']), null);
  assert.equal(urgentReason(['--urgent-reason', 'front page 500']), 'front page 500');
});

test('log path and the limits of the three sites', () => {
  assert.equal(releaseLogFile({ PCDEPLOY_LOG: '/x.log' }), '/x.log');
  assert.match(releaseLogFile({}).replace(/\\/g, '/'), /\/\.ops-kit\/pc-deploy\.log$/);
  const cap = (app) => JSON.parse(readFileSync(join(root, 'scripts/deploy/apps', app + '.json'), 'utf8')).release_cap;
  assert.deepEqual([cap('mall'), cap('health'), cap('index')], [{ per_day: 6, gap_minutes: 60 }, { per_day: 6, gap_minutes: 60 }, { per_day: 4, gap_minutes: 60 }]);
});

test('both clients check after the lock and record before the switch', () => {
  const pc = readFileSync(join(root, 'scripts/deploy/pc-deploy.mjs'), 'utf8');
  const order = ['lockAcquireCmd(app, id, 45)', 'checkReleaseCap(', "sshRun('put release script'", "recordRelease(logFile, app, 'switching'", "sshRun('relrun'"].map((s) => pc.indexOf(s));
  assert.ok(order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1])), order.join(','));
  const st = readFileSync(join(root, 'scripts/deploy/static-deploy.mjs'), 'utf8');
  const s = ['checkReleaseCap(', "call('stage'", "'switching'", "call('apply'"].map((x) => st.lastIndexOf(x));
  assert.ok(s.every((n, i) => n > 0 && (i === 0 || n > s[i - 1])), s.join(','));
});
