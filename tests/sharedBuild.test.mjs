import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquire, addPid, goneReason, pidAlive, readLock, release, GRACE_MS } from '../scripts/lib/buildLock.mjs';
import { EXIT, MIN_FREE_BYTES, defaultTree, parseArgs, sharedBuild } from '../scripts/build/shared-build.mjs';

const roots = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'shared-build-')); roots.push(d); return d; };
test.after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });

const request = { holder: 'a', repo: 'site', sha: 'a'.repeat(40), limitMinutes: 30 };
const sys = (over = {}) => ({ now: Date.now(), bootedAt: Date.now() - 86_400_000, alive: () => true, ...over });

test('lock: the second caller is refused and told who holds it', () => {
  const file = join(tmp(), 'lock');
  assert.equal(acquire(file, { ...request, pid: 11 }, sys()).ok, true);
  const second = acquire(file, { ...request, holder: 'b', pid: 22 }, sys());
  assert.equal(second.ok, false);
  assert.equal(second.holder.holder, 'a');
  assert.ok(second.holder.startedAt && second.holder.limitMinutes === 30);
});

test('lock: freed when the holder is gone, not while its build still runs', () => {
  const file = join(tmp(), 'lock');
  const first = acquire(file, { ...request, pid: 11 }, sys());
  addPid(file, first.lock, 12);
  const childOnly = sys({ alive: (pid) => pid === 12 });
  assert.equal(acquire(file, { ...request, holder: 'b', pid: 22 }, childOnly).ok, false);
  const next = acquire(file, { ...request, holder: 'b', pid: 22 }, sys({ alive: () => false }));
  assert.equal(next.ok, true);
  assert.match(next.tookOver.reason, /processes are gone/);
  assert.equal(release(file, first.lock), false, 'the old holder cannot free the new one');
  assert.equal(readLock(file).holder, 'b');
  assert.equal(release(file, next.lock), true);
});

test('lock: gone after a restart, long past the limit, or unreadable', () => {
  const lock = { pids: [1], startedAt: new Date(1_000_000).toISOString(), limitMinutes: 10 };
  const at = (now, bootedAt = 0) => goneReason(lock, { now, bootedAt, alive: () => true });
  assert.equal(at(1_000_000 + 10 * 60_000), null);
  assert.match(at(2_000_000, 1_500_000), /restarted/);
  assert.match(at(1_000_001 + 10 * 60_000 + GRACE_MS), /limit passed/);
  const file = join(tmp(), 'lock');
  writeFileSync(file, '{half');
  assert.equal(acquire(file, request, sys()).ok, true);
  assert.equal(pidAlive(process.pid), true);
});

test('arguments', () => {
  assert.deepEqual(parseArgs(['--run', 'a', '--run', 'b', '--limit', '5']).run, ['a', 'b']);
  for (const bad of [[], ['--run'], ['--run', 'a', '--limit', 'x'], ['--nope', '1'], ['run', 'a']]) assert.throws(() => parseArgs(bad), bad.join(' '));
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function site() {
  const root = tmp();
  const repo = join(root, 'site');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  const commit = (text) => {
    writeFileSync(join(repo, 'page.txt'), text);
    writeFileSync(join(repo, 'package.json'), '{"name":"site"}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', text);
    return git(repo, 'rev-parse', 'HEAD');
  };
  const sha = commit('one');
  const env = { BUILD_LOCK_FILE: join(root, 'lock'), SHARED_BUILD_ROOT: join(root, 'trees'), ...{} };
  return { root, repo, sha, env, commit, tree: join(root, 'trees', 'site') };
}
const node = (code) => `node -e "${code}"`;
const build = async (s, args, extra = {}) => {
  const out = [];
  const opts = parseArgs(['--repo', s.repo, '--install', node('0'), ...args]);
  const code = await sharedBuild(opts, { env: s.env, log: (line) => out.push(line), pollMs: 20, ...extra });
  return { code, out: out.join('\n') };
};

test('builds the asked commit in the shared tree, says its SHA, frees the lock', async () => {
  const s = site();
  s.commit('two');
  const r = await build(s, ['--sha', s.sha, '--run', node("require('fs').copyFileSync('page.txt','out.txt')")]);
  assert.equal(r.code, EXIT.ok, r.out);
  assert.match(r.out, new RegExp(`shared-build: OK repo=site sha=${s.sha}`));
  assert.equal(readFileSync(join(s.tree, 'out.txt'), 'utf8'), 'one');
  assert.equal(existsSync(join(s.repo, 'out.txt')), false);
  assert.equal(existsSync(s.env.BUILD_LOCK_FILE), false);
  assert.equal(defaultTree(s.tree, s.env), s.tree, 'every working tree of a repository shares one build tree');
});

test('tracked files the build rewrote are put back; a failed build frees the lock and names the SHA', async () => {
  const s = site();
  const r = await build(s, ['--run', node("require('fs').writeFileSync('page.txt','x');process.exit(7)")]);
  assert.equal(r.code, EXIT.failed);
  assert.match(r.out, new RegExp(`FAILED repo=site sha=${s.sha}.*exit 7`));
  assert.equal(readFileSync(join(s.tree, 'page.txt'), 'utf8'), 'one');
  assert.equal(existsSync(s.env.BUILD_LOCK_FILE), false);
});

test('a build over its limit is stopped and the lock freed', async () => {
  const s = site();
  const pidFile = join(s.root, 'pid').replaceAll('\\', '/');
  const r = await build(s, ['--limit', '0.05', '--run', node(`require('fs').writeFileSync('${pidFile}',String(process.pid));setTimeout(()=>{},60000)`)]);
  assert.equal(r.code, EXIT.timeout, r.out);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 50 && pidAlive(pid); i++) await new Promise((done) => setTimeout(done, 100));
  assert.equal(pidAlive(pid), false, 'the build itself is gone, not only its shell');
  assert.equal(existsSync(s.env.BUILD_LOCK_FILE), false);
});

test('files left rewritten by a killed run are put back by the next one', async () => {
  const s = site();
  assert.equal((await build(s, ['--run', node('0')])).code, EXIT.ok);
  const running = join(s.repo, '.git', 'worktrees', 'site', 'shared-build-running');
  assert.equal(existsSync(running), false);
  writeFileSync(running, '');
  writeFileSync(join(s.tree, 'page.txt'), 'half built');
  assert.equal((await build(s, ['--run', node('0')])).code, EXIT.ok);
  assert.equal(readFileSync(join(s.tree, 'page.txt'), 'utf8'), 'one');
  assert.equal(existsSync(running), false);
});

test('busy: refused with the holder named, and --wait takes it once freed', async () => {
  const s = site();
  const held = acquire(s.env.BUILD_LOCK_FILE, { ...request, holder: 'other lane' });
  const r = await build(s, ['--run', node('0')]);
  assert.equal(r.code, EXIT.busy);
  assert.match(r.out, /BUSY, held by other lane/);
  assert.equal(existsSync(s.tree), false);
  setTimeout(() => release(s.env.BUILD_LOCK_FILE, held.lock), 100);
  assert.equal((await build(s, ['--wait', '1', '--run', node('0')])).code, EXIT.ok);
});

test('under 10 GB free nothing is touched', async () => {
  const s = site();
  const r = await build(s, ['--run', node('0')], { free: () => MIN_FREE_BYTES - 1 });
  assert.equal(r.code, EXIT.disk);
  assert.equal(existsSync(s.tree), false);
  assert.equal(existsSync(s.env.BUILD_LOCK_FILE), false);
});

test('dependencies are installed once per manifest, and only when an install command is given', async () => {
  const s = site();
  const count = join(s.root, 'installs').replaceAll('\\', '/');
  const install = node(`require('fs').appendFileSync('${count}','i')`);
  const run = (args) => sharedBuild(parseArgs(['--repo', s.repo, '--run', node('0'), ...args]), { env: s.env, log: () => {} });
  assert.equal(await run([]), EXIT.failed);
  assert.equal(await run(['--install', install]), EXIT.ok);
  assert.equal(await run([]), EXIT.ok);
  writeFileSync(join(s.repo, 'package.json'), '{"name":"site","version":"2"}\n');
  git(s.repo, 'commit', '-qam', 'deps');
  assert.equal(await run([]), EXIT.failed);
  assert.equal(await run(['--install', install]), EXIT.ok);
  assert.equal(readFileSync(count, 'utf8'), 'ii');
});

test('refuses a tree it did not make, a dirty build tree, and a linked node_modules', async () => {
  const s = site();
  const lane = join(s.root, 'lane');
  git(s.repo, 'worktree', 'add', '-q', '--detach', lane);
  await assert.rejects(build(s, ['--tree', lane, '--run', node('0')]), /not a build tree/);
  await assert.rejects(build(s, ['--tree', join(s.repo, 'in'), '--run', node('0')]), /outside/);
  assert.equal((await build(s, ['--run', node('0')])).code, EXIT.ok);
  writeFileSync(join(s.tree, 'page.txt'), 'hand edit');
  await assert.rejects(build(s, ['--run', node('0')]), /has changes/);
  assert.equal(readFileSync(join(s.tree, 'page.txt'), 'utf8'), 'hand edit');
  git(s.tree, 'checkout', '-q', '--', '.');
  const elsewhere = join(s.root, 'modules');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(s.tree, 'node_modules'), 'junction');
  await assert.rejects(build(s, ['--run', node('0')]), /is a link/);
  rmSync(join(s.tree, 'node_modules'));
  assert.equal(existsSync(s.env.BUILD_LOCK_FILE), false);
});

test('the command line reports status and usage', () => {
  const env = { ...process.env, BUILD_LOCK_FILE: join(tmp(), 'lock') };
  const cli = (...args) => spawnSync(process.execPath, ['scripts/build/shared-build.mjs', ...args], { env, encoding: 'utf8', cwd: new URL('..', import.meta.url) });
  assert.match(cli('--status').stdout, /shared-build: free/);
  assert.equal(cli().status, EXIT.usage);
});
