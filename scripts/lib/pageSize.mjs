// Page-size limits: how one page is measured and judged. No network, no files: the callers hand in the HTML and a way to read
// the files it names. The limits themselves live in each repository's own config file.
import { gzipSync } from 'node:zlib';

export const METRICS = [
  'html', // the HTML, bytes
  'htmlGzip',
  'visible', // the HTML without the contents of its scripts (the tags stay)
  'noScript', // the HTML without its script elements
  'scripts', // the script files the HTML names, each gzipped on its own and added
  'css', // the same for stylesheets
  'ownScripts', // scripts above the framework's share (baselineScripts in the config)
  'jsonLdOffset', // bytes before the first JSON-LD block; a page without one fails
];

export const gzipSize = (buffer) => gzipSync(buffer).length;

const attr = (tag, name) => tag.match(new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'))?.slice(1).find((v) => v !== undefined);

/** The script and stylesheet URLs a page names. A nomodule script is for old browsers only and other sites' files are not ours. */
export function assetUrls(html, { prefix = '', preload = false, fileOnly = false } = {}) {
  const scripts = new Set();
  const css = new Set();
  const ours = (url) => url && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url) && url.startsWith(prefix);
  const key = (url) => (fileOnly ? url.split(/[?#]/)[0] : url);
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    if (/^<script/i.test(tag)) {
      const src = attr(tag, 'src');
      if (!/\snomodule(?=[\s=/>])/i.test(tag) && ours(src)) scripts.add(key(src));
      continue;
    }
    const rel = attr(tag, 'rel')?.toLowerCase();
    const href = attr(tag, 'href');
    if (!ours(href)) continue;
    if (rel === 'stylesheet') css.add(key(href));
    else if (preload && rel === 'preload' && attr(tag, 'as')?.toLowerCase() === 'script') scripts.add(key(href));
  }
  return { scripts: [...scripts], css: [...css] };
}

export function measureHtml(html) {
  const bytes = (text) => Buffer.byteLength(text, 'utf8');
  let scriptContents = 0;
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) scriptContents += bytes(m[1]);
  const ld = html.indexOf('application/ld+json');
  return {
    html: bytes(html),
    htmlGzip: gzipSize(Buffer.from(html, 'utf8')),
    visible: bytes(html) - scriptContents,
    noScript: bytes(html.replace(/<script[\s\S]*?<\/script>/gi, '')),
    jsonLdOffset: ld >= 0 ? bytes(html.slice(0, ld)) : null,
  };
}

/**
 * @param {string} html
 * @param {(url: string) => Promise<number | null>} assetSize gzip bytes of a named file, null when it is not there
 */
export async function measurePage(html, assetSize, config = {}) {
  const named = assetUrls(html, config.assets);
  const missing = [];
  const sum = async (urls) => {
    let total = 0;
    for (const url of urls) {
      const size = await assetSize(url);
      if (size === null) missing.push(url);
      else total += size;
    }
    return total;
  };
  const sizes = { ...measureHtml(html), scripts: await sum(named.scripts), css: await sum(named.css) };
  sizes.ownScripts = Math.max(0, sizes.scripts - (config.baselineScripts ?? 0));
  return { sizes, missing };
}

/** A limit is a number of bytes, or text such as "60 KB" (1 KB = 1,024 bytes). */
export function limitBytes(value) {
  if (Number.isInteger(value) && value >= 0) return value;
  const m = /^(\d+(?:\.\d+)?) ?KB$/.exec(String(value));
  return m ? Math.floor(Number(m[1]) * 1024) : null;
}

const asText = (bytes, limit) => (typeof limit === 'string' ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`);

/** Problems that make a config unusable. A misspelt name must stop the check, never pass it. */
export function configProblems(config) {
  const problems = [];
  const limits = (where, set, needed) => {
    if (needed && !Object.keys(set ?? {}).length) problems.push(`${where}: no limits`);
    for (const [metric, value] of Object.entries(set ?? {})) {
      if (!METRICS.includes(metric)) problems.push(`${where}: unknown measure "${metric}"`);
      else if (limitBytes(value) === null) problems.push(`${where}: "${value}" is not a limit`);
      if (metric === 'ownScripts' && !Number.isInteger(config.baselineScripts)) problems.push(`${where}: ownScripts needs baselineScripts`);
    }
  };
  const entry = (where, e) => {
    if (!e?.name) problems.push(`${where}: no name`);
    limits(e?.name ?? where, e?.max, true);
    limits(e?.name ?? where, e?.warn, false);
  };
  if (!config || typeof config !== 'object') return ['the config is not an object'];
  const types = config.types ?? [];
  const pages = config.pages ?? [];
  types.forEach((t, i) => {
    entry(`types[${i}]`, t);
    if (!t.match) problems.push(`${t.name}: no match pattern`);
  });
  pages.forEach((p, i) => {
    entry(`pages[${i}]`, p);
    if (!p.path?.startsWith('/')) problems.push(`${p.name}: path must start with /`);
  });
  if (config.otherwise) entry('otherwise', config.otherwise);
  if (!pages.length && !config.otherwise) problems.push('neither pages (for a server) nor otherwise (for a folder) is set');
  limits('every page', config.every?.max, false);
  return problems;
}

/** The type of a built page: the first pattern that matches, else "otherwise". */
export const pageType = (page, config) => (config.types ?? []).find((t) => new RegExp(t.match).test(page)) ?? config.otherwise;

export function judge(page, sizes, rule, every = {}) {
  const failures = [];
  const warnings = [];
  const over = (set, out, tag) => {
    for (const [metric, limit] of Object.entries(set ?? {})) {
      const value = sizes[metric];
      if (value === null) out.push(`${page}: no JSON-LD block (${tag})`);
      else if (value > limitBytes(limit)) out.push(`${page}: ${metric} ${asText(value, limit)}, limit ${typeof limit === 'string' ? limit : `${limit} B`} (${tag})`);
    }
  };
  over(every.max, failures, 'every page');
  over(rule.max, failures, rule.name);
  over(rule.warn, warnings, rule.name);
  return { failures, warnings };
}
