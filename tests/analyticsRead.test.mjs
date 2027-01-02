// Tests for scripts/analytics (one reader for the figures of all sites). Fixtures only: no key, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, weekRanges, loadSite } from '../scripts/analytics/read.mjs';
import { makePage } from '../scripts/analytics/weekly.mjs';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const SA = { client_email: 'fake-sa@fake-proj.iam.gserviceaccount.com', private_key: privateKey };
const BING_KEY = 'FAKEBINGKEY123456';
const CLARITY = 'FAKECLARITYTOKEN987654';
const ENV = { MALL_GOOGLE_SA_KEY_FILE: 'fake-key.json', MALL_GA4_PROPERTY_ID: '123', MALL_GSC_SITE_URL: 'sc-domain:example.org', BING_WEBMASTER_API_KEY: BING_KEY, MALL_BING_SITE_URL: 'https://example.org/', MALL_CLARITY_API_TOKEN: CLARITY };
const NOW = new Date('2027-01-05T03:00:00Z');
const SECRETS = [BING_KEY, CLARITY, SA.client_email, 'PRIVATE KEY', 'FAKEACCESS', 'fake-key.json'];
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const bingDate = (d) => '/Date(' + Date.parse(d + 'T00:00:00Z') + ')/';

function fixtures({ fail = {}, empty = false, seen = [] } = {}) {
  return async (url, o = {}) => {
    const u = String(url);
    seen.push({ u, ua: o.headers?.['user-agent'] });
    const source = u.includes('oauth2') ? 'token' : u.includes('analyticsdata') ? 'ga4' : u.includes('searchAnalytics') ? 'gsc' : u.includes('bing.com') ? 'bing' : 'clarity';
    if (fail[source]) return json({ error: 'body with ' + BING_KEY }, fail[source]);
    if (source === 'token') return json({ access_token: 'FAKEACCESS-1' });
    if (source === 'clarity') {
      if (empty) return json([]);
      return json(u.includes('dimension1=URL') ? [{ metricName: 'Traffic', information: [{ Url: 'https://example.org/a?q=someone', totalSessionCount: '30' }] }]
        : [{ metricName: 'Traffic', information: [{ totalSessionCount: '100' }] }, { metricName: 'DeadClickCount', information: [{ sessionsCount: '100', sessionsWithMetricPercentage: 6 }] }, { metricName: 'ScrollDepth', information: [{ averageScrollDepth: 55 }] }]);
    }
    if (source === 'bing') {
      if (empty) return json({ d: [] });
      return json({ d: u.includes('GetQueryStats') ? [{ Query: 'kamen', Clicks: 2, Impressions: 20, Date: bingDate('2027-01-02') }] : [{ Date: bingDate('2027-01-02'), Clicks: 4, Impressions: 40 }, { Date: bingDate('2026-01-01'), Clicks: 99, Impressions: 99 }] });
    }
    if (empty) return json({});
    const body = JSON.parse(o.body);
    if (source === 'ga4') {
      if (!body.dimensions) return json({ rows: [{ metricValues: [{ value: '7' }, { value: '9' }, { value: '20' }] }] });
      return json({ rows: [{ dimensionValues: [{ value: '/a?email=someone' }], metricValues: [{ value: '5' }] }] });
    }
    return json({ rows: [{ keys: body.dimensions ? ['https://example.org/a#x'] : undefined, clicks: 3, impressions: 100, ctr: 0.03, position: 8.44 }] });
  };
}

const dir = () => mkdtempSync(join(tmpdir(), 'analytics-'));
async function read(argv, opts = {}, env = ENV) {
  const out = dir();
  const r = await run({ argv: [...argv, '--out-dir=' + out], env, fetchFn: fixtures(opts), now: NOW, readFile: () => JSON.stringify(SA) });
  const text = r.file ? readFileSync(r.file, 'utf8') : '';
  for (const s of SECRETS) assert.ok(!(r.text + text).includes(s), 'leaked ' + s);
  return { ...r, out, data: text ? JSON.parse(text) : null };
}

test('one day: every source, the file is <site>/<date>.json, addresses lose their query string', async () => {
  const seen = [];
  const r = await read(['mall'], { seen });
  assert.equal(r.code, 0);
  assert.ok(r.file.replace(/\\/g, '/').endsWith('/mall/2027-01-02.json'), r.file); // three days before 01-05
  assert.match(r.text, /all sources read/);
  assert.deepEqual([r.data.ga4.day.visitors, r.data.ga4.day.sessions, r.data.ga4.day.views], [7, 9, 20]);
  assert.equal(r.data.ga4.day.pages[0].page, '/a');
  assert.deepEqual([r.data.gsc.day.clicks, r.data.gsc.day.ctr, r.data.gsc.day.position], [3, 3, 8.4]);
  assert.equal(r.data.gsc.day.pages[0].page, 'https://example.org/a');
  assert.deepEqual([r.data.bing.day.clicks, r.data.bing.day.impressions, r.data.bing.day.queries[0].query], [4, 40, 'kamen']);
  assert.deepEqual([r.data.clarity.sessions, r.data.clarity.dead_clicks.sessions, r.data.clarity.rage_clicks, r.data.clarity.pages[0].page], [100, 6, null, 'https://example.org/a']);
  assert.equal(seen.filter((s) => s.u.includes('clarity.ms')).length, 2);
  assert.ok(seen.every((s) => s.ua === 'data-research-bot/1.0'));
});

test('refused, limit reached and failed say why; no figure is written as 0', async () => {
  const r = await read(['mall'], { fail: { ga4: 403, gsc: 500, clarity: 429, bing: 401 } });
  assert.equal(r.code, 1); // every source said not read
  assert.match(r.text, /NOTHING WAS READ/);
  assert.deepEqual(r.data.ga4.day, { status: 'not read', reason: 'GA4: refused (HTTP 403)' });
  assert.deepEqual(r.data.gsc.day, { status: 'not read', reason: 'Search Console: failed (HTTP 500)' });
  assert.deepEqual(r.data.bing.day, { status: 'not read', reason: 'Bing: refused (HTTP 401)' });
  assert.deepEqual(r.data.clarity, { status: 'not read', reason: 'Clarity: limit reached (HTTP 429)' });
  assert.match(r.text, /limit reached/);
});

test('an empty answer is "not read", and a thrown error keeps its address out', async () => {
  const r = await read(['mall'], { empty: true });
  for (const v of [r.data.ga4.day, r.data.gsc.day, r.data.bing.day, r.data.clarity]) assert.equal(v.status, 'not read');
  const out = dir();
  const t = await run({ argv: ['mall', '--out-dir=' + out], env: ENV, now: NOW, readFile: () => JSON.stringify(SA), fetchFn: async (u) => { throw new Error('connect ' + u); } });
  const text = t.text + readFileSync(t.file, 'utf8');
  for (const s of SECRETS) assert.ok(!text.includes(s), 'leaked ' + s);
  assert.match(text, /Bing: no answer/);
});

test('nothing set: names only, no call; a key file that cannot be read is said', async () => {
  const none = await run({ argv: ['blog', '--out-dir=' + dir()], env: {}, now: NOW, fetchFn: async () => { throw new Error('no network expected'); } });
  assert.match(none.text, /GA4: not set: BLOG_GOOGLE_SA_KEY_FILE/);
  assert.match(none.text, /Bing: not set: BLOG_BING_WEBMASTER_API_KEY or BING_WEBMASTER_API_KEY/);
  const bad = await run({ argv: ['mall', '--out-dir=' + dir()], env: ENV, now: NOW, fetchFn: fixtures(), readFile: () => { throw new Error('ENOENT fake-key.json'); } });
  assert.match(bad.text, /the key file cannot be read/);
  assert.ok(!bad.text.includes('fake-key.json'));
});

test('usage and site settings: four sites, names only', async () => {
  for (const argv of [[], ['nosuch'], ['../mall'], ['mall', '--date=2027-13-01']]) assert.equal((await run({ argv, env: {}, now: NOW })).code, 64, argv.join(' '));
  for (const site of ['mall', 'health', 'blog', 'j172']) {
    for (const names of Object.values(loadSite(site).env)) for (const n of names) assert.match(n, /^[A-Za-z0-9_]+$/);
  }
});

test('refused and limit reached, for each source and for the sign-in', async () => {
  const labels = { ga4: 'GA4', gsc: 'Search Console', bing: 'Bing', clarity: 'Clarity', token: 'Google sign-in of the service account' };
  for (const [source, label] of Object.entries(labels)) {
    for (const [status, words] of [[403, 'refused'], [429, 'limit reached']]) {
      const r = await read(['mall'], { fail: { [source]: status } });
      assert.match(r.text, new RegExp(label + ': ' + words + ' \\(HTTP ' + status + '\\)'), source + ' ' + status);
    }
  }
});

test('after a 403 or 429 that host is not asked again; one readable source is a success', async () => {
  for (const status of [403, 429]) {
    const seen = [];
    const r = await read(['mall', '--week'], { fail: { ga4: status }, seen });
    assert.equal(seen.filter((s) => s.u.includes('analyticsdata')).length, 1);
    assert.match(r.data.ga4.before.reason, new RegExp('not asked, this host answered HTTP ' + status));
    assert.equal(r.code, 0);
    const signIn = [];
    const t = await read(['mall'], { fail: { token: status }, seen: signIn });
    assert.equal(signIn.filter((s) => s.u.includes('oauth2')).length, 1);
    assert.match(t.data.gsc.day.reason, /Google sign-in of the service account: not asked/);
  }
});

test('a past date does not call Clarity; query rows outside the days are said, not shown as none', async () => {
  const seen = [];
  const r = await read(['mall', '--date=2026-12-01'], { seen });
  assert.deepEqual(r.data.clarity, { status: 'not read', reason: 'Clarity: has no past dates' });
  assert.equal(seen.filter((s) => s.u.includes('clarity.ms')).length, 0);
  const base = fixtures();
  const out = dir();
  const t = await run({ argv: ['mall', '--out-dir=' + out], env: ENV, now: NOW, readFile: () => JSON.stringify(SA), fetchFn: async (u, o) => (String(u).includes('GetQueryStats') ? json({ d: [{ Query: 'old', Clicks: 1, Impressions: 1, Date: bingDate('2026-11-01') }] }) : base(u, o)) });
  assert.match(JSON.parse(readFileSync(t.file, 'utf8')).bing.day.queries, /^not read: Bing gives query rows/);
});

test('week file and the page for all sites: same days, change to the week before, missing sites say so', async () => {
  assert.deepEqual(weekRanges('2027-01-02'), { week: { start: '2026-12-27', end: '2027-01-02' }, before: { start: '2026-12-20', end: '2026-12-26' } });
  const r = await read(['mall', '--week']);
  assert.ok(r.file.replace(/\\/g, '/').endsWith('/mall/week-2027-01-02.json'), r.file);
  assert.equal(r.data.ga4.before.status, 'ok');
  assert.equal(r.data.bing.before.status, 'not read'); // the fixture has no day in the week before
  mkdirSync(join(r.out, 'health'), { recursive: true });
  writeFileSync(join(r.out, 'health', 'week-2027-01-02.json'), '{broken');
  const page = readFileSync(makePage({ to: '2027-01-02', outDir: r.out }), 'utf8');
  assert.match(page, /## mall\n\n\| source \| figure \| week \| before \| change \|/);
  assert.match(page, /\| GA4 \| visitors \| 7 \| 7 \| \+0% \|/);
  assert.match(page, /\| Bing \| clicks \| 4 \| not read \| - \|/);
  assert.match(page, /## health\n\nnot read: no week file/);
  assert.match(page, /## blog\n\nnot read/);
  for (const s of SECRETS) assert.ok(!page.includes(s));
});
