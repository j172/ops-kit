#!/usr/bin/env node
// Change a site's database settings from the PC (ORDER-SETTINGS-DB-1225, Q2783). Transport only: it runs the site's own
// scripts/settings-db.mjs in the live release over ssh. The site script validates the value, logs the change and prints old -> new.
//
//   node --env-file=<ops env> scripts/ops/settings.mjs <mall|health|both> list | get KEY | set KEY | undo KEY
//        [--q Q123] [--by NAME] [--value-file F] [--go] [--json]
//
// Without --go nothing is written; --go needs --q and --by. `set` takes the value (JSON) from stdin or --value-file (a PC file), never from the command line.
// health: list and get only. set and undo refuse health (also as part of `both`) until HSA orders them opened.
// Exit: 0 ok, 2 refused, 3 database unreadable, 4 host or script unreachable, 64 usage. `both` exits with the highest.
// Environment (names only, never printed): SSH_HOST SSH_PORT SSH_USER SSH_KEY_PATH (or MALL_SSH_* / HEALTH_SSH_*),
// MALL_PCDEPLOY_APP_DIR / HEALTH_PCDEPLOY_APP_DIR (PCDEPLOY_APP_DIR for a single site), the same for PCDEPLOY_PATH_PREFIX.
// As in pc-deploy: a relative SSH_KEY_PATH is under PCDEPLOY_KEY_ROOT; SSH_KEY_PASSPHRASE reaches ssh through an askpass helper
// that holds no value (the value is only in the ssh process's environment).
// Optional, per site: MALL_SETTINGS_HOST_ENV_FILE / HEALTH_SETTINGS_HOST_ENV_FILE = path on the HOST of the site's settings file.
// It is only handed to node as --env-file=; this program never opens, copies or prints it. Unset = the site script loads its own
// (a script that cannot then answers 3, database unreadable). $HOME in the value is expanded by the host.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The agreed key lists. A name that is not here never reaches the host; no secret is ever a setting. */
export const KEYS = Object.freeze({
  mall: Object.freeze(['quiet.owner', 'line.pause', 'line.catchup', 'line.guard', 'posts.slots', 'posts.per_slot', 'posts.daily_max']),
  health: Object.freeze(['posts.daily_max', 'posts.summary_telegram_daily_max', 'line.daily_cap', 'line.red_only_percent']),
});

export const USAGE = 'usage: settings.mjs <mall|health|both> list | get KEY | set KEY | undo KEY [--q Qn] [--by NAME] [--value-file F] [--go] [--json]';

class Stop extends Error {
  constructor(code, message) { super(message); this.exit = code; }
}

export function parseArgs(argv) {
  const out = { words: [], go: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--go') out.go = true;
    else if (a === '--json') out.json = true;
    else if (a === '--q' || a === '--by' || a === '--value-file') {
      if (argv[i + 1] === undefined) throw new Stop(64, USAGE);
      out[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) throw new Stop(64, USAGE);
    else out.words.push(a);
  }
  const [target, command, key, extra] = out.words;
  if (!['mall', 'health', 'both'].includes(target) || !['list', 'get', 'set', 'undo'].includes(command) || extra !== undefined || (command !== 'list') !== (key !== undefined)) throw new Stop(64, USAGE);
  const sites = target === 'both' ? ['mall', 'health'] : [target];
  for (const site of sites) if (key !== undefined && !KEYS[site].includes(key)) throw new Stop(2, `refused: ${key} is not an agreed key of ${site}`);
  if (out.q !== undefined && !/^Q\d+[a-z]?$/.test(out.q)) throw new Stop(2, 'refused: --q is the number of the owner\'s decision, like Q123');
  if (out.by !== undefined && !/^[A-Za-z0-9_.-]{1,32}$/.test(out.by)) throw new Stop(2, 'refused: --by takes 1 to 32 letters, digits, "_", "." or "-"');
  const writes = command === 'set' || command === 'undo';
  if (writes && sites.includes('health')) throw new Stop(2, 'refused: set and undo are not open for health; list and get are');
  if (out.go && writes && !out.q) throw new Stop(2, 'refused: --go needs --q with the number of the owner\'s decision');
  if (out.go && writes && !out.by) throw new Stop(2, 'refused: --go needs --by with who makes the change');
  if (!writes && (out.go || out.q !== undefined || out.by !== undefined)) throw new Stop(64, USAGE);
  if (command !== 'set' && out['value-file'] !== undefined) throw new Stop(64, USAGE);
  return { ...out, target, command, key, sites };
}

/** ssh arguments and the remote command for one site. Every word of the command comes from a fixed list or a checked pattern. */
export function plan(site, args, env) {
  const P = site.toUpperCase() + '_';
  const single = args.sites.length === 1;
  const own = (name) => env[P + name] || (single ? env[name] : undefined);
  const ssh = (name) => env[P + 'SSH_' + name] || env['SSH_' + name];
  const host = ssh('HOST'), user = ssh('USER'), keyRaw = env[P + 'SSH_KEY'] || env.SSH_KEY_PATH, port = ssh('PORT') || '22';
  const keyPath = keyRaw && !/^([A-Za-z]:|[\\/])/.test(keyRaw) && env.PCDEPLOY_KEY_ROOT ? join(env.PCDEPLOY_KEY_ROOT, keyRaw) : keyRaw;
  const appDir = own('PCDEPLOY_APP_DIR'), prefix = own('PCDEPLOY_PATH_PREFIX');
  const missing = [['SSH_HOST', host], ['SSH_USER', user], ['SSH_KEY_PATH', keyRaw], [(single ? '' : P) + 'PCDEPLOY_APP_DIR', appDir]].filter(([, v]) => !v).map(([n]) => n);
  if (missing.length) throw new Stop(4, `not set in the environment: ${missing.join(', ')}`);
  if (/[^A-Za-z0-9_./~-]/.test(appDir)) throw new Stop(4, 'PCDEPLOY_APP_DIR has characters this program does not pass to the host');
  if (prefix && !/^[A-Za-z0-9_./~$-]+$/.test(prefix)) throw new Stop(4, 'PCDEPLOY_PATH_PREFIX has characters this program does not pass to the host');
  const envFile = env[P + 'SETTINGS_HOST_ENV_FILE'];
  if (envFile && !/^[A-Za-z0-9_./~$-]+$/.test(envFile)) throw new Stop(4, P + 'SETTINGS_HOST_ENV_FILE has characters this program does not pass to the host');
  const cyg = (p) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d) => '/cygdrive/' + d.toLowerCase()).replace(/\\/g, '/') : p);
  const words = ['node', ...(envFile ? [`--env-file="${envFile}"`] : []), 'scripts/settings-db.mjs', args.command];
  if (args.key !== undefined) words.push(args.key);
  if (args.q !== undefined) words.push('--q', args.q);
  if (args.by !== undefined) words.push('--by', args.by);
  if (args.go) words.push('--go');
  if (args.json) words.push('--json');
  const command = `cd ${appDir}/current && ${prefix ? `PATH="${prefix}:$PATH" ` : ''}${words.join(' ')}`;
  const sshArgs = ['-i', cyg(keyPath), '-p', port, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15', `${user}@${host}`, command];
  return { sshArgs, command };
}

/** The environment of the ssh process, and how to remove the helper afterwards. */
export function askpass(env) {
  if (!env.SSH_KEY_PASSPHRASE) return { childEnv: env, done: () => {} };
  const dir = mkdtempSync(join(tmpdir(), 'opssettings-'));
  const helper = join(dir, 'ap.cmd');
  writeFileSync(helper, '@echo %SSH_PP%\r\n');
  const path = process.platform === 'win32' ? helper.replace(/^([A-Za-z]):/, (_, d) => '/cygdrive/' + d.toLowerCase()).replace(/\\/g, '/') : helper;
  const childEnv = { ...env, SSH_ASKPASS: path, SSH_ASKPASS_REQUIRE: 'force', SSH_PP: env.SSH_KEY_PASSPHRASE, DISPLAY: 'x' };
  return { childEnv, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** `exec(sshArgs, input, childEnv)` returns { status, stdout, stderr }; passed in so tests never open a connection. */
export function run(argv, { env, exec, readValue }) {
  const args = parseArgs(argv);
  const plans = args.sites.map((site) => ({ site, ...plan(site, args, env) })); // every site is checked before any is contacted
  const input = args.command === 'set' ? readValue(args['value-file']) : '';
  if (args.command === 'set' && !input.trim()) throw new Stop(2, 'refused: no value on stdin');
  const out = [], err = [];
  let exit = 0;
  const { childEnv, done } = askpass(env);
  try {
    for (const { site, sshArgs } of plans) {
      const tag = args.sites.length > 1 ? `${site}: ` : '';
      const r = exec(sshArgs, input, childEnv);
      const code = [0, 2, 3, 64].includes(r.status) ? r.status : 4;
      for (const line of String(r.stdout ?? '').split('\n')) if (line.trim()) out.push(tag + line);
      // ssh's own messages can name the host or the account, so they are not repeated.
      if (code === 4 && args.go) err.push(`${tag}no answer from the host (code ${r.status ?? 'none'}): the change may or may not be written; run get`);
      else if (code === 4) err.push(`${tag}host or site script not reachable (code ${r.status ?? 'none'})`);
      else if (code !== 0) err.push(tag + String(r.stderr ?? '').trim());
      exit = Math.max(exit, code);
    }
  } finally {
    done();
  }
  return { exit, out, err };
}

function main() {
  const env = process.env;
  const exec = (sshArgs, input, childEnv) => spawnSync(env.SSH_BIN || 'ssh', sshArgs, { input, env: childEnv, encoding: 'utf8', timeout: 120000 });
  const readValue = (file) => readFileSync(file ?? 0, 'utf8');
  try {
    const { exit, out, err } = run(process.argv.slice(2), { env, exec, readValue });
    for (const l of out) console.log(l);
    for (const l of err) console.error(l);
    process.exitCode = exit;
  } catch (e) {
    console.error(e.exit ? e.message : `failed: ${e.code ?? e.name}`);
    process.exitCode = e.exit ?? 4;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
