#!/usr/bin/env node
// Fails when a page grew past its limit. Reads a static build folder, or asks a running site. See docs/PAGE-SIZE.md.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configProblems, gzipSize, judge, limitBytes, measurePage, pageType } from '../lib/pageSize.mjs';

export const EXIT = { ok: 0, over: 1, broken: 2 };
const USAGE = `usage: page-size.mjs --config <file.json|file.mjs> (--dir <build folder> | --base <url> | --start "<server command with {port}>")
       [--ready <path>] [--json <file>]`;

const htmlFiles = (dir, base = '') =>
  readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) return htmlFiles(dir, rel);
    return e.name.endsWith('.html') ? [rel] : [];
  });

/** Every .html file of a static build, each against its type. */
export async function checkFolder(dir, config) {
  if (!existsSync(dir)) return { rows: [], failures: [`no build output at ${dir}: build first`], warnings: [] };
  const found = htmlFiles(dir).sort();
  const failures = (config.required ?? []).filter((page) => !found.includes(page)).map((page) => `${page}: missing from the build output`);
  const warnings = [];
  if (!found.length) failures.push(`no HTML page in ${dir}`);
  if (found.length && !config.otherwise) return { rows: [], failures: [...failures, 'a folder check needs "otherwise" in the config'], warnings };
  const sizes = new Map();
  const root = resolve(dir);
  const rows = [];
  for (const page of found) {
    const size = async (url) => {
      const path = decodeURIComponent(url.split(/[?#]/)[0]);
      const file = resolve(path.startsWith('/') ? root : dirname(join(root, page)), `.${path.startsWith('/') ? '' : '/'}${path}`);
      if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) return null;
      if (!sizes.has(file)) sizes.set(file, gzipSize(readFileSync(file)));
      return sizes.get(file);
    };
    const rule = pageType(page, config);
    // A file named twice with different query strings is one file on disk.
    const html = readFileSync(join(root, page), 'utf8');
    const m = await measurePage(html, size, { ...config, assets: { ...config.assets, fileOnly: true } });
    failures.push(...m.missing.map((url) => `${page}: names ${url}, which is not in the build output`));
    const verdict = judge(page, m.sizes, rule, config.every);
    failures.push(...verdict.failures);
    warnings.push(...verdict.warnings);
    rows.push({ page, type: rule.name, rule, ...m.sizes });
  }
  return { rows, failures, warnings };
}

async function get(url, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': 'page-size-check (read-only)' }, signal: AbortSignal.timeout(60_000) });
      return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
    } catch (e) {
      if (attempt >= tries) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** The pages listed in the config, asked from a running site. */
export async function checkSite(base, config) {
  const failures = [];
  const warnings = [];
  const rows = [];
  const sizes = new Map();
  if (!config.pages?.length) return { rows, failures: ['a site check needs "pages" in the config'], warnings };
  for (const rule of config.pages) {
    const page = rule.path;
    const at = new URL(base.replace(/\/$/, '') + page);
    try {
      const res = await get(at.href);
      if (res.status !== 200) {
        failures.push(`${page}: answered ${res.status} (${rule.name})`);
        continue;
      }
      const size = async (url) => {
        const href = new URL(url, at).href;
        if (!sizes.has(href)) {
          const file = await get(href);
          sizes.set(href, file.status === 200 ? gzipSize(file.body) : null);
        }
        return sizes.get(href);
      };
      const m = await measurePage(res.body.toString('utf8'), size, config);
      failures.push(...m.missing.map((url) => `${page}: names ${url}, which the site does not serve`));
      const verdict = judge(page, m.sizes, rule, config.every);
      failures.push(...verdict.failures);
      warnings.push(...verdict.warnings);
      rows.push({ page, type: rule.name, rule, ...m.sizes });
    } catch (e) {
      failures.push(`${page}: could not be fetched (${e.cause?.code ?? e.message})`);
    }
  }
  return { rows, failures, warnings };
}

/** One line per type: the largest value of each limited measure, beside its limit. */
export function summaryLines(rows) {
  const types = new Map();
  for (const row of rows) types.set(row.type, [...(types.get(row.type) ?? []), row]);
  return [...types].map(([type, of]) => {
    const parts = Object.entries(of[0].rule.max).map(([metric, limit]) => {
      const largest = Math.max(...of.map((row) => row[metric] ?? 0));
      const shown = typeof limit === 'string' ? `${(largest / 1024).toFixed(1)}/${limitBytes(limit) / 1024} KB` : `${largest}/${limit} B`;
      return `${metric} ${shown}`;
    });
    return `${type} (${of.length} page(s)), largest/limit: ${parts.join(', ')}`;
  });
}

async function loadConfig(file) {
  if (/\.m?js$/.test(file)) return (await import(pathToFileURL(resolve(file)).href)).default;
  return JSON.parse(readFileSync(file, 'utf8'));
}

const freePort = () =>
  new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

// A server that ended on its own between the check and here is not an error of the check.
function stopTree(child) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch (e) {
    console.error(`page-size: the server was not stopped (${e.message.split('\n')[0]})`);
  }
}

// Starts the site's own server in a process tree of its own; only that tree is stopped afterwards.
async function withServer(command, readyPath, waitMs, work) {
  const port = await freePort();
  const child = spawn(command.replaceAll('{port}', port), { shell: true, stdio: 'ignore', detached: process.platform !== 'win32' });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  try {
    const until = Date.now() + waitMs;
    for (;;) {
      if (exited) throw new Error('the server command ended before it answered');
      try {
        await get(base + readyPath, 1);
        break;
      } catch (e) {
        if (Date.now() > until) throw new Error(`the server did not answer within ${waitMs / 1000} s`, { cause: e });
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    return await work(base);
  } finally {
    if (!exited) stopTree(child);
  }
}

export function parseArgs(argv) {
  const opts = { ready: '/' };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].slice(2);
    if (!argv[i].startsWith('--') || !['config', 'dir', 'base', 'start', 'ready', 'json'].includes(name) || argv[i + 1] === undefined) {
      throw new Error(`unknown or incomplete argument: ${argv[i]}`);
    }
    opts[name] = argv[i + 1];
  }
  if (!opts.config || [opts.dir, opts.base, opts.start].filter(Boolean).length !== 1) throw new Error('--config and exactly one of --dir, --base, --start');
  return opts;
}

export async function run(opts, { log = console.log, env = process.env, waitMs = 180_000 } = {}) {
  const config = await loadConfig(opts.config);
  const problems = configProblems(config);
  if (problems.length) throw new Error(`config ${opts.config}: ${problems.join('; ')}`);
  const result = opts.dir
    ? await checkFolder(opts.dir, config)
    : opts.base
      ? await checkSite(opts.base, config)
      : await withServer(opts.start, opts.ready, waitMs, (base) => checkSite(base, config));
  const { rows, failures, warnings } = result;
  for (const line of summaryLines(rows)) log(line);
  for (const line of warnings) log(`warn ${line}`);
  for (const line of failures) log(`FAIL ${line}`);
  log(failures.length ? `page-size: ${failures.length} failure(s)` : `page-size: ${rows.length} page(s) within limits`);
  if (opts.json) writeFileSync(opts.json, JSON.stringify(rows.map(({ rule, ...row }) => row), null, 1));
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, ['### Page size', '', ...summaryLines(rows).map((l) => `- ${l}`), ...failures.map((f) => `- FAIL ${f}`), ''].join('\n'));
  }
  return failures.length ? EXIT.over : EXIT.ok;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = await run(parseArgs(process.argv.slice(2)));
  } catch (e) {
    console.error(`page-size: could not run: ${e.message}\n${USAGE}`);
    process.exitCode = EXIT.broken;
  }
}
