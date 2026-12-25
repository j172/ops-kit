// threads-token-exchange with a fake fetch, file system and prompt: no network, no real secrets file, invented values only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { run, saveKeys, writeAtomic, parseArgs, targetFrom, UA } from '../scripts/ops/threads-token-exchange.mjs';

const NOW = new Date('2031-05-10T08:00:00Z');
const DIR = path.join(os.tmpdir(), 'fake', 'site-a');
const FILE = path.join(DIR, 'threads.env');
const CONFIG = path.join(os.tmpdir(), 'fake', 'threads-config.json');
const CONFIG_TEXT = JSON.stringify({ accounts: { 'site-a': { file: 'site-a/threads.env', prefix: 'SITEA_' } } });
const SECRET = 'FAKEAPPSECRET_aaaaaaaaaa';
const SHORT = 'FAKESHORTTOKEN_bbbbbbbbbb';
const LONG = 'FAKELONGTOKEN_cccccccccc';
const LONG2 = 'FAKENEWTOKEN_dddddddddd';
const json = (status, body) => ({ status, text: async () => JSON.stringify(body) });
const exchanged = json(200, { access_token: LONG, expires_in: 5184000 });
const who = (username = 'invented_one', id = '111') => json(200, { id, username });
const stored = (name = 'invented_one', id = '111', issued = '2031-05-01T00:00:00Z') =>
  `SITEA_APP_SECRET=${SECRET}\nSITEA_ACCESS_TOKEN=${LONG}\nSITEA_TOKEN_EXPIRES_AT=2031-06-30T00:00:00Z\nSITEA_TOKEN_ISSUED_AT=${issued}\n` +
  `${id ? `SITEA_USER_ID=${id}\n` : ''}${name ? `SITEA_USERNAME=${name}\n` : ''}KEEP=1\n`;

function world(files = {}, answers = [], secrets = []) {
  const fs = { [CONFIG]: CONFIG_TEXT, ...files };
  const calls = [];
  const out = [];
  const writes = [];
  const queue = [...answers];
  const deps = {
    fetch: async (u, init) => {
      calls.push({ url: new URL(u), ua: init.headers['user-agent'], saidSoFar: out.join('\n') });
      const a = queue.shift();
      if (!a) throw new Error('unexpected extra call');
      return a;
    },
    readFile: (f) => {
      if (!(f in fs)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return fs[f];
    },
    writeFile: (f, t) => {
      writes.push({ f, saidSoFar: out.join('\n') });
      fs[f] = t;
    },
    exists: (f) => f === DIR || f in fs,
    readSecret: async () => secrets.shift() ?? '',
    now: () => NOW,
    out: (l) => out.push(l),
  };
  return { fs, calls, out, writes, deps, text: () => out.join('\n') };
}
const go = (w, opts = {}) => run({ app: 'site-a', config: CONFIG, ...opts }, w.deps);
const noSecretPrinted = (w) => {
  for (const s of [SECRET, SHORT, LONG, LONG2]) assert.ok(!w.text().includes(s), `printed ${s}`);
};

test('exchange: names the account before storing, keeps other lines, prints no secret', async () => {
  const w = world({ [FILE]: `SITEA_APP_SECRET=${SECRET}\nKEEP=1\n` }, [exchanged, who()], [SHORT]);
  assert.equal((await go(w)).ok, true);
  assert.match(w.writes[0].saidSoFar, /this token belongs to @invented_one/);
  assert.match(w.fs[FILE], new RegExp(`SITEA_ACCESS_TOKEN=${LONG}`));
  assert.match(w.fs[FILE], /SITEA_USERNAME=invented_one/);
  assert.match(w.fs[FILE], /SITEA_USER_ID=111/);
  assert.match(w.fs[FILE], /^KEEP=1$/m);
  assert.deepEqual(w.calls.map((c) => c.url.pathname), ['/access_token', '/v1.0/me']);
  assert.ok(w.calls.every((c) => c.url.host === 'graph.threads.com' && c.ua === UA));
  noSecretPrinted(w);
});

test('another account is not written over the stored one, by name, by id or when unrecorded', async () => {
  for (const file of [stored(), stored('', '111'), stored('', '')]) {
    const w = world({ [FILE]: file }, [exchanged, who('invented_two', '222')], [SHORT]);
    assert.equal((await go(w)).ok, false);
    assert.equal(w.fs[FILE], file);
    assert.equal(w.writes.length, 0);
    assert.match(w.text(), /--account invented_two/);
    noSecretPrinted(w);
  }
});

test('replacing another account needs --account and --replace; a wrong --account stops even a fresh file', async () => {
  for (const [file, opts] of [[stored(), { account: 'invented_two' }], [stored(), { replace: true }], [stored('', ''), { account: 'invented_two' }]]) {
    const no = world({ [FILE]: file }, [exchanged, who('invented_two', '222')], [SHORT]);
    assert.equal((await go(no, opts)).ok, false);
    assert.equal(no.writes.length, 0);
    assert.match(no.text(), /--replace/);
  }
  const w = world({ [FILE]: stored() }, [exchanged, who('invented_two', '222')], [SHORT]);
  assert.equal((await go(w, { account: '@Invented_Two', replace: true })).ok, true);
  assert.match(w.fs[FILE], /SITEA_USERNAME=invented_two/);
  const fresh = world({}, [exchanged, who()], [SECRET, SHORT]);
  assert.equal((await go(fresh, { account: 'invented_two' })).ok, false);
  assert.equal(fresh.writes.length, 0);
});

test('nothing is stored when the account cannot be named', async () => {
  const w = world({}, [exchanged, json(500, { error: { code: 1 } })], [SECRET, SHORT]);
  assert.equal((await go(w)).ok, false);
  assert.equal(w.writes.length, 0);
  assert.match(w.text(), /HTTP 500, error code 1/);
  noSecretPrinted(w);
});

test('a failed exchange and a 429 make one call and store nothing', async () => {
  for (const answer of [json(400, { error: { code: 190, message: SHORT } }), json(429, {})]) {
    const w = world({}, [answer], [SECRET, SHORT]);
    assert.equal((await go(w)).ok, false);
    assert.equal(w.calls.length, 1);
    assert.equal(w.writes.length, 0);
    noSecretPrinted(w);
  }
});

test('refresh: asks whose token, then replaces it and backs the old file up', async () => {
  const w = world({ [FILE]: stored() }, [who(), json(200, { access_token: LONG2, expires_in: 5184000 })]);
  assert.equal((await go(w, { refresh: true })).ok, true);
  assert.match(w.calls[1].saidSoFar, /@invented_one/);
  assert.match(w.fs[FILE], new RegExp(`SITEA_ACCESS_TOKEN=${LONG2}`));
  assert.ok(Object.keys(w.fs).some((f) => f.startsWith(`${FILE}.bak-`)));
  noSecretPrinted(w);
});

test('refresh: a stored token of another account than recorded, a young one and an expired one stay as they are', async () => {
  const wrong = world({ [FILE]: stored() }, [who('invented_two', '222')]);
  assert.equal((await go(wrong, { refresh: true })).ok, false);
  assert.equal(wrong.calls.length, 1);
  assert.equal(wrong.writes.length, 0);
  const young = world({ [FILE]: stored('invented_one', '111', '2031-05-10T00:00:00Z') });
  assert.equal((await go(young, { refresh: true })).ok, true);
  assert.equal(young.calls.length + young.writes.length, 0);
  const old = world({ [FILE]: stored().replace('2031-06-30', '2031-05-09') });
  assert.equal((await go(old, { refresh: true })).ok, false);
  assert.equal(old.calls.length + old.writes.length, 0);
});

test('check: writes nothing without --store, and --store obeys the same account rule', async () => {
  const look = world({ [FILE]: stored() }, [who('invented_two', '222'), json(200, { access_token: LONG2, expires_in: 100000 })], [SHORT]);
  assert.equal((await go(look, { check: true })).ok, true);
  assert.equal(look.writes.length, 0);
  const keep = world({ [FILE]: stored() }, [who('invented_two', '222'), json(200, { access_token: LONG2, expires_in: 100000 })], [SHORT]);
  assert.equal((await go(keep, { check: true, store: true })).ok, false);
  assert.equal(keep.writes.length, 0);
  noSecretPrinted(keep);
});

test('dry run: no network, no writes, no prompt', async () => {
  for (const mode of [{}, { refresh: true }, { check: true }]) {
    const w = world({ [FILE]: stored() });
    await go(w, { ...mode, dryRun: true });
    assert.equal(w.calls.length + w.writes.length, 0);
  }
});

test('a secret not in the file is asked for and saved with the token', async () => {
  const w = world({}, [exchanged, who()], [SECRET, SHORT]);
  assert.equal((await go(w)).ok, true);
  assert.match(w.fs[FILE], new RegExp(`SITEA_APP_SECRET=${SECRET}`));
  noSecretPrinted(w);
});

test('exchange: no usable token, a network error, a non-JSON answer, no short token and no folder all store nothing', async () => {
  const bad = [json(200, {}), json(200, { access_token: LONG }), { status: 502, text: async () => '<html>' }];
  for (const answer of bad) {
    const w = world({}, [answer], [SECRET, SHORT]);
    assert.equal((await go(w)).ok, false);
    assert.equal(w.writes.length, 0);
  }
  const offline = world({}, [], [SECRET, SHORT]);
  offline.deps.fetch = async () => {
    throw Object.assign(new Error(SHORT), { cause: { code: 'ECONNRESET' } });
  };
  assert.equal((await go(offline)).ok, false);
  assert.match(offline.text(), /network ECONNRESET/);
  noSecretPrinted(offline);
  const empty = world({}, [], [SECRET, '']);
  assert.equal((await go(empty)).ok, false);
  const folderless = world();
  folderless.deps.exists = (f) => f !== DIR && f in folderless.fs;
  assert.equal((await go(folderless)).ok, false);
  assert.equal(empty.calls.length + folderless.calls.length + empty.writes.length + folderless.writes.length, 0);
});

test('refresh: no expiry date makes no call; a refused or rate-limited refresh keeps the stored token', async () => {
  const unknown = world({ [FILE]: stored().replace(/^SITEA_TOKEN_EXPIRES_AT=.*\n/m, '') });
  assert.equal((await go(unknown, { refresh: true })).ok, false);
  assert.equal(unknown.calls.length + unknown.writes.length, 0);
  for (const answer of [json(400, { error: { code: 190 } }), json(429, {})]) {
    const w = world({ [FILE]: stored() }, [who(), answer]);
    assert.equal((await go(w, { refresh: true })).ok, false);
    assert.equal(w.calls.length, 2);
    assert.equal(w.writes.length, 0);
    noSecretPrinted(w);
  }
});

test('check --store: saves the refreshed token; an unrefreshable one only with --long; a rejected one never', async () => {
  const good = world({}, [who(), json(200, { access_token: LONG2, expires_in: 5184000 })], [SHORT]);
  assert.equal((await go(good, { check: true, store: true })).ok, true);
  assert.match(good.fs[FILE], new RegExp(`SITEA_ACCESS_TOKEN=${LONG2}`));
  assert.match(good.fs[FILE], /SITEA_USERNAME=invented_one/);
  const young = json(400, { error: { code: 10 } });
  const no = world({}, [who(), young], [SHORT]);
  assert.equal((await go(no, { check: true, store: true })).ok, false);
  assert.equal(no.writes.length, 0);
  const long = world({}, [who(), young], [SHORT]);
  assert.equal((await go(long, { check: true, store: true, long: true })).ok, true);
  assert.match(long.fs[FILE], new RegExp(`SITEA_ACCESS_TOKEN=${SHORT}`));
  const rejected = world({}, [json(401, { error: { code: 190 } })], [SHORT]);
  assert.equal((await go(rejected, { check: true, store: true })).ok, false);
  assert.equal(rejected.calls.length, 1);
  assert.equal(rejected.writes.length, 0);
  for (const w of [good, no, long, rejected]) noSecretPrinted(w);
});

test('saveKeys: replaces in place, appends, backs up, and refuses a value with a line break', () => {
  const w = world({ [FILE]: 'A=1\nB=2\n' });
  saveKeys(FILE, { A: '9', C: '3' }, w.deps);
  assert.equal(w.fs[FILE], 'A=9\nB=2\nC=3\n');
  assert.equal(w.fs[`${FILE}.bak-20310510-080000`], 'A=1\nB=2\n');
  assert.throws(() => saveKeys(FILE, { A: 'x\ny' }, w.deps), /line break/);
});

test('a token pasted where a name belongs is not repeated', async () => {
  const long = 'FAKEPASTEDTOKEN_'.repeat(4);
  for (const opts of [{ app: long }, { account: long }]) {
    const w = world();
    assert.equal((await go(w, opts)).ok, false);
    assert.ok(!w.text().includes(long));
  }
});

test('writeAtomic: a failed rename leaves no temp copy of the secrets', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'threads-atomic-'));
  try {
    const target = path.join(dir, 'threads.env');
    mkdirSync(path.join(target, 'occupied'), { recursive: true });
    assert.throws(() => writeAtomic(target, 'invented'));
    assert.deepEqual(readdirSync(dir), ['threads.env']);
    writeAtomic(path.join(dir, 'ok.env'), 'invented');
    assert.equal(readFileSync(path.join(dir, 'ok.env'), 'utf8'), 'invented');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config: the app must be named and known; "~" and relative paths resolve', async () => {
  const w = world();
  assert.equal((await run({ config: CONFIG }, w.deps)).ok, false);
  assert.equal((await run({ app: 'site-b', config: CONFIG }, w.deps)).ok, false);
  assert.equal((await run({ app: 'site-a', config: `${CONFIG}.none` }, w.deps)).ok, false);
  assert.match(w.text(), /no account entry "site-b"/);
  assert.equal(targetFrom(JSON.stringify({ accounts: { a: { file: '~/x/t.env', prefix: 'P_' } } }), 'a', DIR, '/home/invented').file, path.join('/home/invented', 'x/t.env'));
  assert.throws(() => targetFrom('{"accounts":{"a":{"file":"t.env","prefix":"bad prefix"}}}', 'a', DIR), /prefix/);
});

test('arguments: a mistyped flag or a missing value stops the run, and is not echoed', () => {
  assert.deepEqual(parseArgs(['--app', 'site-a', '--dry-run']), { app: 'site-a', dryRun: true });
  assert.match(parseArgs(['--dryrun']).bad, /unknown argument/);
  assert.match(parseArgs(['--app', '--refresh']).bad, /needs a value/);
  assert.ok(!parseArgs([SHORT]).bad.includes(SHORT));
});
