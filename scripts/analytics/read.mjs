#!/usr/bin/env node
// One read-only reader of the figures of every site. See docs/ANALYTICS-READ.md.
//   node --env-file=<the role's file> scripts/analytics/read.mjs <site> [--date=YYYY-MM-DD]   one day
//   node --env-file=<the role's file> scripts/analytics/read.mjs <site> --week [--to=YYYY-MM-DD]   seven days and the seven before
// Options: --out-dir=<dir>, --allow-unpinned. It prints the file it wrote and what was not read; no key, token or account address.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyKitSums } from '../lib/pcDeploy.mjs';
import { readGa4, readGsc, readBing, readClarity, stopRefusedHosts } from './sources.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const defaultOutDir = () => join(homedir(), 'mall-wt', '_scratch', 'analytics');
export const LAG_DAYS = 3; // Search Console is complete about three days later

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && day(Date.parse(s)) === s;
export const weekRanges = (to) => {
  const end = Date.parse(to);
  return { week: { start: day(end - 6 * 864e5), end: to }, before: { start: day(end - 13 * 864e5), end: day(end - 7 * 864e5) } };
};

export function loadSite(site) {
  const file = join(here, 'apps', site + '.json');
  if (!/^[a-z0-9-]+$/.test(site) || !existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** The settings hold NAMES of environment variables; the values come from the env file of the role that runs this. */
function settings(cfg, env) {
  const value = (names) => [].concat(names || []).map((n) => String(env[n] || '').trim()).find(Boolean) || '';
  return {
    keyFile: value(cfg.env.google_key_file), property: String(cfg.ga4_property_id || value(cfg.env.ga4_property_id)),
    gscSite: String(cfg.gsc_site || value(cfg.env.gsc_site)), bingKey: value(cfg.env.bing_key), bingSite: String(cfg.bing_site || value(cfg.env.bing_site)), clarity: value(cfg.env.clarity_token),
  };
}

async function readSources({ s, cfg, sa, saError, fetchFn, ranges, clarityDays }) {
  const missing = (label, ...names) => ({ status: 'not read', reason: label + ': not set: ' + names.flat().join(' or ') });
  const dated = async (read) => { const out = {}; for (const [name, range] of Object.entries(ranges)) out[name] = await read(range); return out; };
  const each = (answer) => Object.fromEntries(Object.keys(ranges).map((name) => [name, answer]));
  const google = async (label, value, names, read) => {
    if (!s.keyFile) return each(missing(label, cfg.env.google_key_file));
    if (!value) return each(missing(label, names));
    if (!sa) return each({ status: 'not read', reason: label + ': ' + saError });
    return dated(read);
  };
  return {
    ga4: await google('GA4', s.property, cfg.env.ga4_property_id, (range) => readGa4({ fetchFn, sa, property: s.property, range })),
    gsc: await google('Search Console', s.gscSite, cfg.env.gsc_site, (range) => readGsc({ fetchFn, sa, site: s.gscSite, range })),
    bing: s.bingKey && s.bingSite ? await dated((range) => readBing({ fetchFn, key: s.bingKey, site: s.bingSite, range })) : each(missing('Bing', cfg.env.bing_key, cfg.env.bing_site)),
    clarity: !clarityDays ? { status: 'not read', reason: 'Clarity: has no past dates' } : s.clarity ? await readClarity({ fetchFn, token: s.clarity, days: clarityDays }) : missing('Clarity', cfg.env.clarity_token),
  };
}

export async function run({ argv, env, fetchFn = fetch, now = new Date(), readFile = (p) => readFileSync(p, 'utf8'), writeFile = (p, t) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); } }) {
  const opt = (n) => argv.find((a) => a.startsWith('--' + n + '='))?.slice(n.length + 3);
  const site = argv.find((a) => !a.startsWith('--'));
  const usage = 'usage: read.mjs <site> [--date=YYYY-MM-DD | --week [--to=YYYY-MM-DD]] [--out-dir=<dir>]';
  const cfg = site ? loadSite(site) : null;
  if (!cfg) return { code: 64, text: usage };
  const week = argv.includes('--week');
  const asked = opt(week ? 'to' : 'date');
  const latest = day(now.getTime() + 8 * 3600000 - LAG_DAYS * 864e5);
  const date = asked || latest;
  if (!isDay(date)) return { code: 64, text: usage };

  const s = settings(cfg, env);
  let sa = null, saError = '';
  if (s.keyFile) {
    try { sa = JSON.parse(readFile(s.keyFile)); if (!sa.client_email || !sa.private_key) { sa = null; saError = 'the key file has no account in it'; } }
    catch { saError = 'the key file cannot be read'; }
  }
  const ranges = week ? weekRanges(date) : { day: { start: date, end: date } };
  // Clarity only answers for the days before the call: a back-dated run would file today's figures under an old date and use up the 10 calls a day
  const sources = await readSources({ s, cfg, sa, saError, fetchFn: stopRefusedHosts(fetchFn), ranges,clarityDays: date < latest ? 0 : week ? 3 : 1 });
  const result = { site, [week ? 'to' : 'date']: date, ranges, read_at: now.toISOString(), clarity_covers: 'the ' + (week ? '3 days' : '24 hours') + ' before read_at, not the dates above', ...(argv.includes('--allow-unpinned') ? { unpinned: true } : {}), ...sources };

  // last line of defence: none of these belongs in any output
  let text = JSON.stringify(result, null, 2);
  for (const secret of [s.bingKey, s.clarity, sa?.private_key, sa?.client_email, s.keyFile]) {
    if (secret && secret.length >= 6) for (const form of [secret, JSON.stringify(secret).slice(1, -1)]) text = text.split(form).join('[redacted]');
  }
  const file = join(opt('out-dir') || defaultOutDir(), site, (week ? 'week-' : '') + date + '.json');
  writeFile(file, text + '\n');
  const answers = Object.values(sources).flatMap((v) => (v.status ? [v] : Object.values(v)));
  const skipped = answers.filter((v) => v.status !== 'ok').map((v) => v.reason);
  const nothing = skipped.length === answers.length; // the file still says why; the run itself failed
  return { code: nothing ? 1 : 0, text: 'wrote ' + file + (nothing ? '\nNOTHING WAS READ' : '') + (skipped.length ? '\n' + [...new Set(skipped)].join('\n') : '\nall sources read'), file };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const argv = process.argv.slice(2);
  const kitRoot = resolve(here, '../..');
  const site = argv.find((a) => !a.startsWith('--')) || '';
  const files = ['scripts/analytics/read.mjs', 'scripts/analytics/sources.mjs', 'scripts/lib/pcDeploy.mjs', ...(loadSite(site) ? ['scripts/analytics/apps/' + site + '.json'] : [])];
  const bad = verifyKitSums(kitRoot, readFileSync(join(kitRoot, 'SHA256SUMS'), 'utf8'), files);
  if (bad.length && !argv.includes('--allow-unpinned')) { console.error('STOP: ops-kit files differ from SHA256SUMS: ' + bad.join(', ')); process.exit(2); }
  if (bad.length) console.error('!!!!!! UNPINNED OPS-KIT: ' + bad.join(', ') + ' differ from SHA256SUMS; UNREVIEWED code runs with your keys (--allow-unpinned) !!!!!!');
  run({ argv, env: process.env }).then((r) => { console.log(r.text); process.exitCode = r.code; }, () => { console.error('STOP: the read failed'); process.exitCode = 1; });
}
