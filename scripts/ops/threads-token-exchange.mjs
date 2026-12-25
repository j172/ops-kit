#!/usr/bin/env node
// Turns a one-hour Threads token (the "Generate Token" button of the Meta dashboard) into a 60-day one, stores it in the app's own
// secrets file, and refreshes it later. No secret is printed, pasted into a chat or written anywhere else.
//
// Which file and which key names belong to an app comes from a config file kept OUTSIDE this repository (--config, or the
// environment variable THREADS_TOKEN_CONFIG). Its shape, with invented values:
//   { "accounts": { "site-a": { "file": "~/.secrets/site-a/threads.env", "prefix": "SITEA_THREADS_" } } }
// Keys in that file: <prefix>APP_SECRET, ACCESS_TOKEN, TOKEN_EXPIRES_AT, TOKEN_ISSUED_AT, USER_ID, USERNAME. A relative "file"
// is resolved from the config's folder.
//
// Before anything is stored the tool prints which @account the token belongs to. It does not overwrite a file that holds another
// account's token (or a token whose account is not recorded) unless --account names the new token's account AND --replace is given.
// Every rewrite keeps the old file as <file>.bak-<time>: those copies still hold the old secrets; delete them when not needed.
//
// Modes: (default) exchange | --refresh (renew the stored token, at least 24 h old and not expired) | --check [--store] [--long]
// Flags: --app <name> (required) --account <username> --replace --dry-run (no network, no writes) --stdin
// One attempt, no retry loop; on failure only the HTTP status and error code are shown; on HTTP 429 it says wait.
//   GET /access_token?grant_type=th_exchange_token&client_secret=<app secret>&access_token=<short token>
//   GET /refresh_access_token?grant_type=th_refresh_token&access_token=<long token>
//   GET /v1.0/me?fields=id,username&access_token=<token>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const UA = 'data-research-bot/1.0';
const HOST = 'graph.threads.com';
const VERSION = 'v1.0';
const DAY = 24 * 3600 * 1000;
const LIFETIME_DAYS = 60;

export const keysFor = (prefix) => ({
  secret: `${prefix}APP_SECRET`,
  token: `${prefix}ACCESS_TOKEN`,
  expires: `${prefix}TOKEN_EXPIRES_AT`,
  issued: `${prefix}TOKEN_ISSUED_AT`,
  userId: `${prefix}USER_ID`,
  username: `${prefix}USERNAME`,
});

class RateLimited extends Error {}

export function parseEnv(text) {
  const out = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

/** The secrets file and key names of one app, from the config. Throws with a message that holds no file content. */
export function targetFrom(configText, app, configDir, home = os.homedir()) {
  let config;
  try {
    config = JSON.parse(configText);
  } catch {
    throw new Error('the config is not valid JSON');
  }
  const entry = config?.accounts && Object.hasOwn(config.accounts, app) ? config.accounts[app] : null;
  if (!entry) throw new Error(`the config has no account entry "${app}"`);
  if (typeof entry.file !== 'string' || !entry.file) throw new Error(`"${app}" has no "file"`);
  if (typeof entry.prefix !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.prefix)) throw new Error(`"${app}" has no usable "prefix"`);
  const file = /^~[\\/]/.test(entry.file) ? path.join(home, entry.file.slice(2)) : path.resolve(configDir, entry.file);
  return { file, keys: keysFor(entry.prefix) };
}

/** One GET. Never throws except RateLimited. Failure text = HTTP status + numeric error code only (no message, no URL). */
async function get(deps, pathname, params) {
  let res;
  try {
    res = await deps.fetch(`https://${HOST}${pathname}?${new URLSearchParams(params).toString()}`, {
      method: 'GET',
      headers: { 'user-agent': UA, accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { ok: false, json: {}, why: `network ${e?.cause?.code || e?.name || 'error'}` };
  }
  let json = {};
  try {
    const p = JSON.parse(await res.text());
    if (p && typeof p === 'object') json = p;
  } catch {
    /* non-JSON body */
  }
  if (res.status === 429) throw new RateLimited();
  if (res.status >= 200 && res.status < 300 && !json.error) return { ok: true, json };
  const code = typeof json.error?.code === 'number' ? `, error code ${json.error.code}` : '';
  return { ok: false, json, why: `HTTP ${res.status}${code}` };
}

/** Rewrites the secrets file: keeps every other line, replaces or appends the given keys, backs the old file up first. */
export function saveKeys(file, values, deps) {
  if (!deps.exists(path.dirname(file))) throw new Error('secret folder not found');
  let lines = [];
  if (deps.exists(file)) {
    const old = deps.readFile(file);
    const stamp = deps.now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
    deps.writeFile(`${file}.bak-${stamp}`, old);
    lines = old.split(/\r?\n/).filter((l) => l.length > 0);
  }
  const pending = { ...values };
  lines = lines.map((l) => {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l);
    if (m && Object.hasOwn(pending, m[1])) {
      const v = pending[m[1]];
      delete pending[m[1]];
      return `${m[1]}=${v}`;
    }
    return l;
  });
  for (const [k, v] of Object.entries(pending)) lines.push(`${k}=${v}`);
  for (const l of lines) if (/[\r\n]/.test(l)) throw new Error('refusing to write a value with a line break');
  deps.writeFile(file, `${lines.join('\n')}\n`);
}

const isoDay = (d) => d.toISOString().slice(0, 10);
const handle = (s) => String(s ?? '').trim().replace(/^@/, '').toLowerCase();

/** Asks whose token this is and says so. { me } when known, { why } when not. */
async function whoIs(ctx, token) {
  const r = await get(ctx.deps, `/${VERSION}/me`, { fields: 'id,username', access_token: token });
  if (!r.ok || !r.json.id || !r.json.username) return { why: r.ok ? 'no account name in the answer' : r.why };
  const me = { id: String(r.json.id), username: handle(r.json.username) };
  if (!/^[a-z0-9._]+$/.test(me.username) || !/^\d+$/.test(me.id)) return { why: 'the account name or id has unexpected characters' };
  ctx.say(`this token belongs to @${me.username}`);
  return { me };
}

/** Why this account's token must not be written into the file; '' when it may. */
export function refusal(env, keys, me, account, replace) {
  if (account && handle(account) !== me.username) return `--account says @${handle(account)}, but the token belongs to @${me.username}`;
  // --account only confirms who the new token is; taking over another account's file needs --replace as well, so that a wrong
  // --app with a habitual --account cannot do it.
  if (account && replace) return '';
  const name = handle(env[keys.username]);
  const id = String(env[keys.userId] ?? '').trim();
  const again = `check --app; add --account ${me.username} --replace only if you really mean to replace it`;
  if (name) return name === me.username ? '' : `the file holds the token of @${name}; ${again}`;
  if (id) return id === me.id ? '' : `the file holds the token of another account (user id ${id}); ${again}`;
  if (env[keys.token]) return `the file holds a token whose account is not recorded; ${again}`;
  return '';
}

/** App and account names are short; anything else (a pasted token) is refused without being repeated. */
const NAME = /^@?[A-Za-z0-9._-]{1,30}$/;

/** Runs the tool. deps: { fetch, readFile, writeFile, exists, readSecret, now, out } (all injectable). Returns { ok, exit }. */
export async function run(opts, depsIn = {}) {
  const deps = {
    fetch: depsIn.fetch ?? globalThis.fetch,
    readFile: depsIn.readFile ?? ((f) => fs.readFileSync(f, 'utf8')),
    writeFile: depsIn.writeFile ?? writeAtomic,
    exists: depsIn.exists ?? ((f) => fs.existsSync(f)),
    readSecret: depsIn.readSecret ?? ((p) => readSecretFromTerminal(p, opts.stdin)),
    now: depsIn.now ?? (() => new Date()),
    out: depsIn.out ?? ((l) => console.log(l)),
  };
  const known = new Set(); // every secret value seen, for the redactor
  const redact = (s) => [...known].filter((v) => v.length >= 6).reduce((a, v) => a.split(v).join('[redacted]'), String(s));
  const say = (s) => deps.out(redact(`[${deps.now().toISOString()}] ${s}`));
  const fail = (s) => {
    say(`FAIL  ${s}`);
    return { ok: false, exit: 1 };
  };

  const config = opts.config ?? process.env.THREADS_TOKEN_CONFIG;
  if (!opts.app) return fail('say which account: --app <name from the config>');
  if (!config) return fail('no config: --config <file> or THREADS_TOKEN_CONFIG');
  if (!NAME.test(opts.app)) return fail('--app is not a name');
  if (opts.account && !NAME.test(opts.account)) return fail('--account is not a user name');
  let file;
  let keys;
  try {
    ({ file, keys } = targetFrom(deps.readFile(config), opts.app, path.dirname(path.resolve(config))));
  } catch (e) {
    return fail(e?.code ? 'cannot read the config' : e.message);
  }
  let env = {};
  if (deps.exists(file)) {
    try {
      env = parseEnv(deps.readFile(file));
    } catch {
      return fail(`cannot read ${path.basename(file)}`);
    }
  }
  for (const k of [keys.secret, keys.token]) if (env[k]) known.add(env[k]);
  const mode = opts.check ? 'check' : opts.refresh ? 'refresh' : 'exchange';
  say(`threads-token-exchange: ${opts.app}, mode ${mode}${opts.dryRun ? ' (dry run: no network, no writes)' : ''}; file ${path.basename(file)}`);

  const ctx = { opts, deps, env, keys, file, known, say, fail };
  try {
    if (mode === 'check') return await doCheck(ctx);
    if (mode === 'refresh') return await doRefresh(ctx);
    return await doExchange(ctx);
  } catch (e) {
    if (e instanceof RateLimited) return fail('429, wait. Do not retry now.');
    return fail(`unexpected error (${e?.name ?? 'error'}). No retry was made.`);
  }
}

async function doExchange(ctx) {
  const { opts, deps, env, keys, file, known, say, fail } = ctx;
  const again = 'Nothing was stored. Generate a NEW short token, wait a few minutes, and run it once more.';
  let secret = (env[keys.secret] ?? '').trim();
  const folder = deps.exists(path.dirname(file));
  if (opts.dryRun) {
    say(`dry run: ${keys.secret} ${secret ? 'present' : 'ABSENT (a hidden prompt would ask for it)'}; secret folder ${folder ? 'exists' : 'MISSING'}`);
    return { ok: Boolean(secret) && folder, exit: 0 };
  }
  if (!folder) return fail('secret folder not found');
  if (!secret) {
    secret = String((await deps.readSecret(`${keys.secret} (hidden, the Threads app secret): `)) ?? '').trim();
    if (!secret) return fail(`${keys.secret} missing`);
    known.add(secret);
  }
  const short = String((await deps.readSecret('Short-lived Threads token (hidden): ')) ?? '').trim();
  if (!short) return fail('no short token given');
  known.add(short);

  const ex = await get(deps, '/access_token', { grant_type: 'th_exchange_token', client_secret: secret, access_token: short });
  const long = typeof ex.json.access_token === 'string' ? ex.json.access_token : '';
  const secs = Number(ex.json.expires_in);
  if (!ex.ok || !long || !Number.isFinite(secs) || secs <= 0) return fail(`exchange failed (${ex.ok ? 'no usable token in the answer' : ex.why}). ${again}`);
  known.add(long);

  const { me, why } = await whoIs(ctx, long);
  if (!me) return fail(`cannot tell whose token this is (${why}). ${again}`);
  const no = refusal(env, keys, me, opts.account, opts.replace);
  if (no) return fail(`${no}. Nothing was stored.`);
  const now = deps.now();
  const expiresAt = new Date(now.getTime() + secs * 1000);
  saveKeys(file, { [keys.secret]: secret, [keys.token]: long, [keys.expires]: expiresAt.toISOString(), [keys.issued]: now.toISOString(), [keys.userId]: me.id, [keys.username]: me.username }, deps);
  say(`OK  stored for @${me.username}; expires ${isoDay(expiresAt)} (${Math.floor(secs / 86400)} days). If you pasted through the clipboard, copy something else now.`);
  return { ok: true, exit: 0 };
}

/** A token pasted without the app secret: ask whose it is, try one refresh (works only on a long-lived token), store only with --store. */
async function doCheck(ctx) {
  const { opts, deps, env, keys, file, known, say, fail } = ctx;
  if (opts.dryRun) {
    say('dry run: would read one token (hidden), ask whose it is and try one refresh');
    return { ok: true, exit: 0 };
  }
  if (opts.store && !deps.exists(path.dirname(file))) return fail('secret folder not found');
  const token = String((await deps.readSecret('Threads token to check (hidden): ')) ?? '').trim();
  if (!token) return fail('no token given');
  known.add(token);
  const { me, why } = await whoIs(ctx, token);
  if (!me) return fail(`token not accepted (${why}). Nothing was written.`);
  const now = deps.now();
  const r = await get(deps, '/refresh_access_token', { grant_type: 'th_refresh_token', access_token: token });
  const next = typeof r.json.access_token === 'string' ? r.json.access_token : '';
  const secs = Number(r.json.expires_in);
  let save = null;
  if (r.ok && next && Number.isFinite(secs) && secs > 0) {
    known.add(next);
    const expiresAt = new Date(now.getTime() + secs * 1000);
    say(`OK  long-lived (refresh worked); valid until ${isoDay(expiresAt)}`);
    save = { [keys.token]: next, [keys.expires]: expiresAt.toISOString() };
  } else {
    say(`NOTE  refresh did not work (${r.ok ? 'no usable token in the answer' : r.why}): short-lived, or younger than 24 h`);
    if (opts.long) save = { [keys.token]: token, [keys.expires]: new Date(now.getTime() + LIFETIME_DAYS * DAY).toISOString() };
  }
  if (!opts.store) {
    say('Nothing was written (add --store to save).');
    return { ok: true, exit: 0 };
  }
  if (!save) return fail('not stored: not confirmed long-lived. Use --long ONLY if you know it is a 60-day token.');
  const no = refusal(env, keys, me, opts.account, opts.replace);
  if (no) return fail(`${no}. Nothing was stored.`);
  saveKeys(file, { ...save, [keys.issued]: now.toISOString(), [keys.userId]: me.id, [keys.username]: me.username }, deps);
  say(`stored for @${me.username} in ${path.basename(file)}`);
  return { ok: true, exit: 0 };
}

async function doRefresh(ctx) {
  const { opts, deps, env, keys, file, known, say, fail } = ctx;
  const token = (env[keys.token] ?? '').trim();
  if (!token) return fail(`${keys.token} is not in ${path.basename(file)}; run the exchange first`);
  const now = deps.now();
  const expires = Date.parse(env[keys.expires] ?? '');
  const issuedRaw = Date.parse(env[keys.issued] ?? '');
  if (Number.isNaN(expires)) return fail(`${keys.expires} missing or unreadable; not guessing whether the token is alive`);
  const issued = Number.isNaN(issuedRaw) ? expires - LIFETIME_DAYS * DAY : issuedRaw;
  if (expires <= now.getTime()) return fail(`the stored token expired on ${isoDay(new Date(expires))} and cannot be refreshed: run the exchange with a new short token`);
  const ageH = (now.getTime() - issued) / 3600000;
  if (ageH < 24) {
    say(`SKIP  the token is ${Math.floor(ageH)} h old; a refresh needs 24 h. Nothing was changed.`);
    return { ok: true, exit: 0 };
  }
  if (opts.dryRun) {
    say(`dry run: token is ${Math.floor(ageH / 24)} days old, ${Math.floor((expires - now.getTime()) / DAY)} days left; would refresh it`);
    return { ok: true, exit: 0 };
  }
  const kept = 'The stored token was kept unchanged. No retry was made.';
  const { me, why } = await whoIs(ctx, token);
  if (!me) return fail(`cannot tell whose token this is (${why}). ${kept}`);
  const no = refusal(env, keys, me, opts.account, opts.replace);
  if (no) return fail(`${no}. ${kept}`);
  const r = await get(deps, '/refresh_access_token', { grant_type: 'th_refresh_token', access_token: token });
  const next = typeof r.json.access_token === 'string' ? r.json.access_token : '';
  const secs = Number(r.json.expires_in);
  if (!r.ok || !next || !Number.isFinite(secs) || secs <= 0) return fail(`refresh failed (${r.ok ? 'no usable token in the answer' : r.why}). ${kept}`);
  known.add(next);
  const expiresAt = new Date(now.getTime() + secs * 1000);
  saveKeys(file, { [keys.token]: next, [keys.expires]: expiresAt.toISOString(), [keys.issued]: now.toISOString(), [keys.userId]: me.id, [keys.username]: me.username }, deps);
  say(`OK  refreshed; expires ${isoDay(expiresAt)} (${Math.floor(secs / 86400)} days)`);
  return { ok: true, exit: 0 };
}

/** Temp file in the same folder, flushed, then renamed: never a half-written secrets file, and no temp copy left behind. */
export function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Hidden prompt on a terminal; with --stdin (or piped input) one line per question from stdin. */
let stdinLines = null;
async function readSecretFromTerminal(prompt, forceStdin) {
  if (forceStdin || !process.stdin.isTTY) {
    if (stdinLines === null) {
      let all = '';
      for await (const chunk of process.stdin) all += String(chunk);
      stdinLines = all.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    }
    return stdinLines.shift() ?? '';
  }
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(buf);
          return;
        }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    stdin.on('data', onData);
  });
}

const USAGE = 'node scripts/ops/threads-token-exchange.mjs --config <file> --app <name> [--account <username> [--replace]] [--refresh | --check [--store] [--long]] [--dry-run] [--stdin]';

/** An unknown flag stops the run: a mistyped --dry-run must not become a real run. */
export function parseArgs(argv) {
  const flags = { '--refresh': 'refresh', '--check': 'check', '--store': 'store', '--long': 'long', '--replace': 'replace', '--dry-run': 'dryRun', '--stdin': 'stdin', '--help': 'help' };
  const values = { '--config': 'config', '--app': 'app', '--account': 'account' };
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (Object.hasOwn(flags, a)) o[flags[a]] = true;
    else if (Object.hasOwn(values, a) && argv[i + 1] && !argv[i + 1].startsWith('--')) o[values[a]] = argv[++i];
    else return { bad: Object.hasOwn(values, a) ? `${a} needs a value` : `unknown argument (number ${i + 1})` }; // never echoed: it could be a pasted token
  }
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || o.bad) {
    if (o.bad) console.error(o.bad);
    console.log(USAGE);
    process.exitCode = o.bad ? 1 : 0;
  } else {
    run(o).then(
      (r) => process.exit(r.exit),
      () => {
        console.error('threads-token-exchange crashed');
        process.exit(2);
      },
    );
  }
}
