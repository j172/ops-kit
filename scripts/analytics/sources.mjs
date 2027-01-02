// The four sources of the one analytics reader. Read-only official APIs. No file is read or written here.
// Model: health scripts/audit/analytics-read.mjs. A source answers { status: 'ok', ... } or { status: 'not read', reason }, never a made-up 0.
import crypto from 'node:crypto';

export const UA = 'data-research-bot/1.0';
const notRead = (reason) => ({ status: 'not read', reason });
class Refused extends Error {}
const n0 = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round = (v, d = 2) => Math.round(n0(v) * 10 ** d) / 10 ** d;
/** Addresses are kept without query string or fragment: they can carry what a visitor typed. */
export const bare = (url) => String(url ?? '').split(/[?#]/)[0];

export const TIMEOUT_MS = 30000;

/** A 403 or 429 stops that host for the rest of the run: later calls to it are not sent. */
export function stopRefusedHosts(fetchFn) {
  const stopped = new Map();
  return async (url, options) => {
    const { host } = new URL(url);
    if (stopped.has(host)) return { ok: false, status: stopped.get(host), notSent: true };
    const r = await fetchFn(url, options);
    if (r.status === 403 || r.status === 429) stopped.set(host, r.status);
    return r;
  };
}

async function call(fetchFn, what, url, options) {
  let r;
  try { r = await fetchFn(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch { throw new Refused(what + ': no answer'); }
  if (r.notSent) throw new Refused(what + ': not asked, this host answered HTTP ' + r.status + ' earlier in this run');
  if (r.status === 401 || r.status === 403) throw new Refused(what + ': refused (HTTP ' + r.status + ')');
  if (r.status === 429) throw new Refused(what + ': limit reached (HTTP 429)');
  if (!r.ok) throw new Refused(what + ': failed (HTTP ' + r.status + ')');
  try { return await r.json(); } catch { throw new Refused(what + ': the answer is not JSON'); }
}

/** Only our own wording reaches the output: a library error could carry a URL with a key in it. */
const guard = async (what, fn) => {
  try { return await fn(); } catch (e) { return notRead(e instanceof Refused ? e.message : what + ': failed'); }
};

export function buildJwt(sa, scope, nowSec) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: sa.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: nowSec, exp: nowSec + 3300 });
  return head + '.' + crypto.createSign('RSA-SHA256').update(head).sign(sa.private_key, 'base64url');
}

async function googleToken(fetchFn, sa, scope) {
  const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: buildJwt(sa, scope, Math.floor(Date.now() / 1000)) });
  const j = await call(fetchFn, 'Google sign-in of the service account', 'https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA }, body });
  return j.access_token;
}

const post = (fetchFn, what, url, token, body) => call(fetchFn, what, url, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify(body) });

export const readGa4 = ({ fetchFn, sa, property, range }) => guard('GA4', async () => {
  const token = await googleToken(fetchFn, sa, 'https://www.googleapis.com/auth/analytics.readonly');
  const url = 'https://analyticsdata.googleapis.com/v1beta/properties/' + encodeURIComponent(property) + ':runReport';
  const report = async (dimension, metrics, limit) => (await post(fetchFn, 'GA4', url, token, {
    dateRanges: [{ startDate: range.start, endDate: range.end }],
    ...(dimension ? { dimensions: [{ name: dimension }], orderBys: [{ metric: { metricName: metrics[0] }, desc: true }], limit } : {}),
    metrics: metrics.map((name) => ({ name })),
  })).rows || [];
  const total = (await report(null, ['activeUsers', 'sessions', 'screenPageViews']))[0];
  if (!total) return notRead('GA4: empty answer for these days');
  const list = async (dimension, metric, limit, key, value) => (await report(dimension, [metric], limit)).map((r) => ({ [key]: bare(r.dimensionValues?.[0]?.value), [value]: n0(r.metricValues?.[0]?.value) }));
  const [visitors, sessions, views] = total.metricValues.map((m) => n0(m.value));
  return {
    status: 'ok', visitors, sessions, views,
    sources: await list('sessionDefaultChannelGroup', 'sessions', 10, 'source', 'sessions'),
    pages: await list('pagePath', 'screenPageViews', 20, 'page', 'views'),
    events: await list('eventName', 'eventCount', 50, 'event', 'count'),
  };
});

export const readGsc = ({ fetchFn, sa, site, range }) => guard('Search Console', async () => {
  const token = await googleToken(fetchFn, sa, 'https://www.googleapis.com/auth/webmasters.readonly');
  const url = 'https://searchconsole.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(site) + '/searchAnalytics/query';
  const query = async (dimension, rowLimit) => (await post(fetchFn, 'Search Console', url, token, { startDate: range.start, endDate: range.end, ...(dimension ? { dimensions: [dimension] } : {}), rowLimit })).rows || [];
  const total = (await query(null, 1))[0];
  if (!total) return notRead('Search Console: no data for these days yet');
  const figures = (r) => ({ clicks: n0(r.clicks), impressions: n0(r.impressions), ctr: round(n0(r.ctr) * 100), position: round(r.position, 1) });
  const list = async (dimension, key, limit) => (await query(dimension, limit)).map((r) => ({ [key]: dimension === 'page' ? bare(r.keys?.[0]) : r.keys?.[0], ...figures(r) }));
  return { status: 'ok', ...figures(total), pages: await list('page', 'page', 20), queries: await list('query', 'query', 20), devices: await list('device', 'device', 5) };
});

const bingDay = (d) => { const ms = Number(String(d).match(/-?\d+/)?.[0]); return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : ''; };

export const readBing = ({ fetchFn, key, site, range }) => guard('Bing', async () => {
  const get = async (method) => {
    const j = await call(fetchFn, 'Bing', 'https://ssl.bing.com/webmaster/api.svc/json/' + method + '?siteUrl=' + encodeURIComponent(site) + '&apikey=' + encodeURIComponent(key), { headers: { 'user-agent': UA } });
    return Array.isArray(j?.d) ? j.d : [];
  };
  const inRange = (r) => { const d = bingDay(r.Date); return d >= range.start && d <= range.end; };
  const days = (await get('GetRankAndTrafficStats')).filter(inRange);
  if (!days.length) return notRead('Bing: no data for these days yet');
  const sum = (rows, f) => rows.reduce((a, r) => a + n0(r[f]), 0);
  const queries = new Map();
  const rows = await get('GetQueryStats');
  const dated = rows.filter(inRange);
  for (const r of dated) {
    const q = queries.get(r.Query) || { query: r.Query, clicks: 0, impressions: 0 };
    q.clicks += n0(r.Clicks); q.impressions += n0(r.Impressions); queries.set(r.Query, q);
  }
  const top = [...queries.values()].sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions).slice(0, 20);
  return { status: 'ok', clicks: sum(days, 'Clicks'), impressions: sum(days, 'Impressions'), queries: rows.length && !dated.length ? 'not read: Bing gives query rows for its own periods, none is dated in these days' : top };
});

/** Clarity gives only the last 1 to 3 days before the call; at most 2 calls (10 a day per project). */
export const readClarity = ({ fetchFn, token, days }) => guard('Clarity', async () => {
  const get = (extra) => call(fetchFn, 'Clarity', 'https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=' + days + extra, { headers: { authorization: 'Bearer ' + token, 'user-agent': UA } });
  const info = (rows, name) => (Array.isArray(rows) ? rows : []).find((r) => String(r?.metricName).toLowerCase() === name.toLowerCase())?.information || [];
  const first = await get('');
  const traffic = info(first, 'Traffic')[0];
  if (!traffic) return notRead('Clarity: empty answer');
  const affected = (name) => { const i = info(first, name)[0]; return i ? { sessions: Math.round((n0(i.sessionsCount) * n0(i.sessionsWithMetricPercentage)) / 100), percent: n0(i.sessionsWithMetricPercentage) } : null; };
  let pages = 'not read: the second call did not answer';
  try {
    pages = info(await get('&dimension1=URL'), 'Traffic').map((r) => ({ page: bare(r.Url || r.url), sessions: n0(r.totalSessionCount) })).filter((p) => p.page).sort((a, b) => b.sessions - a.sessions).slice(0, 20);
  } catch { /* the totals above stand */ }
  const scroll = info(first, 'ScrollDepth')[0];
  return { status: 'ok', days, sessions: n0(traffic.totalSessionCount), scroll_percent: scroll ? n0(scroll.averageScrollDepth) : null, dead_clicks: affected('DeadClickCount'), rage_clicks: affected('RageClickCount'), pages };
});
