// One release cap for every site (Q3826): at most N releases per Taipei day and a gap between two of one site.
// Counted from the release log of this PC only: a release through GitHub Actions or another machine is not seen.
// Lines: `<iso> [app] switching {"id":..}` before the live site is switched, `switched {"id":..}` when it was,
// `not-switched {"id":..}` when the run stopped before the switch. A run with no closing line counts (unknown = counted).
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LOG_HEADER = 'release-log start';
export const releaseLogFile = (env) => env.PCDEPLOY_LOG || join(homedir(), '.ops-kit', 'pc-deploy.log');
const taipeiDate = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);

/** `count` = releases of `app` on the Taipei day of `now`; `last` = time of its latest one on any day (null = none). Urgent ones are in neither. */
export function readReleases(text, app, now) {
  const runs = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(\S+) \[([a-z0-9-]+)\] (switching|switched|not-switched) (\{.*\})\s*$/.exec(line);
    if (!m || m[2] !== app) continue;
    const at = Date.parse(m[1]);
    let d;
    try { d = JSON.parse(m[4]); } catch { continue; }
    if (Number.isNaN(at) || !d.id) continue;
    if (m[3] === 'switching') runs.set(d.id, { at, urgent: Boolean(d.urgent) });
    else if (m[3] === 'not-switched') runs.delete(d.id);
    else if (runs.has(d.id)) runs.get(d.id).at = at;
  }
  const counted = [...runs.values()].filter((r) => !r.urgent);
  return {
    count: counted.filter((r) => taipeiDate(r.at) === taipeiDate(now)).length,
    last: counted.length ? Math.max(...counted.map((r) => r.at)) : null,
  };
}

/** { ok, message }. Anything that cannot be read stops the run; only an urgent reason passes. */
export function checkReleaseCap({ file, app, cap, urgentReason, now = Date.now() }) {
  if (urgentReason) return { ok: true, message: 'release cap PASSED BY URGENT REASON: ' + urgentReason };
  const stop = (why) => ({ ok: false, message: 'release cap: ' + why });
  if (!cap || !Number.isInteger(cap.per_day) || cap.per_day < 1 || !Number.isInteger(cap.gap_minutes) || cap.gap_minutes < 0) return stop('no valid release_cap in apps/' + app + '.json');
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { text = null; }
  // a whole line only: the stop message below is itself written to this log and must not count as the start
  if (text === null || !/^\S+ \[ops-kit\] release-log start[ \t\r]*$/m.test(text)) {
    return stop('the release log ' + file + ' is missing, unreadable or was never started; today\'s count is unknown. To start it once, add the line: ' + new Date(now).toISOString() + ' [ops-kit] ' + LOG_HEADER);
  }
  const { count, last } = readReleases(text, app, now);
  if (count >= cap.per_day) return stop(count + ' releases of ' + app + ' today (Taipei), limit ' + cap.per_day);
  const minutes = last === null ? null : Math.floor((now - last) / 60000);
  if (minutes !== null && minutes < cap.gap_minutes) return stop('the last release of ' + app + ' was ' + minutes + ' min ago, at least ' + cap.gap_minutes + ' min are needed');
  return { ok: true, message: 'release cap ok: ' + count + ' of ' + cap.per_day + ' today' + (minutes === null ? '' : ', last one ' + minutes + ' min ago') };
}

/** Throws when the line cannot be written: a release that cannot be recorded must not start. */
export function recordRelease(file, app, event, data, now = Date.now()) {
  appendFileSync(file, new Date(now).toISOString() + ' [' + app + '] ' + event + ' ' + JSON.stringify(data) + '\n');
}

/** The value of --urgent-reason: undefined = not given, null = given without a usable text. */
export function urgentReason(argv) {
  const i = argv.indexOf('--urgent-reason');
  if (i < 0) return undefined;
  const why = String(argv[i + 1] || '').trim();
  return why.startsWith('--') || why.length < 5 ? null : why;
}
