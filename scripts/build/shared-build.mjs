#!/usr/bin/env node
// Builds one commit of any repository in that repository's shared build tree, one build at a time on this machine.
// See docs/SHARED-BUILD.md.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquire, addPid, defaultLockFile, readLock, release } from '../lib/buildLock.mjs';

export const EXIT = { ok: 0, failed: 1, usage: 2, busy: 3, disk: 4, timeout: 5 };
export const MIN_FREE_BYTES = 10 * 1024 ** 3;
const MARKER = 'shared-build-tree';
const STAMP = 'shared-build-installed';
const RUNNING = 'shared-build-running'; // left behind only by a run that was killed
const USAGE = `usage: shared-build.mjs --run "<command>" [--run ...] [--repo <dir>] [--sha <commit>] [--tree <dir>]
       [--install "<command>"] [--holder <name>] [--limit <minutes>] [--wait <minutes>]
       shared-build.mjs --status`;

export function parseArgs(argv) {
  const opts = { repo: '.', sha: 'HEAD', run: [], limit: 30, wait: 0 };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    if (name === 'status') opts.status = true;
    else if (['repo', 'sha', 'tree', 'install', 'holder', 'limit', 'wait', 'run'].includes(name) && argv[i] !== name && argv[i + 1] !== undefined) {
      const value = argv[++i];
      if (name === 'run') opts.run.push(value);
      else if (name === 'limit' || name === 'wait') opts[name] = Number(value);
      else opts[name] = value;
    } else throw new Error(`unknown or incomplete argument: ${argv[i]}`);
  }
  if (!opts.status && !opts.run.length) throw new Error('at least one --run is needed');
  if (!(opts.limit > 0) || !(opts.wait >= 0)) throw new Error('--limit and --wait are minutes');
  return opts;
}

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitDir = (cwd) => resolve(cwd, git(cwd, 'rev-parse', '--git-dir'));
const commonDir = (cwd) => realpathSync(resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir')));
const inside = (parent, child) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
};

// The repository's main checkout names it, so every working tree of one repository shares one build tree.
export const repoName = (repo) => basename(dirname(commonDir(repo)));
export const defaultTree = (repo, env = process.env) => join(env.SHARED_BUILD_ROOT || join(homedir(), 'shared-build'), repoName(repo));

function existingAncestor(path) {
  let at = resolve(path);
  while (!existsSync(at)) at = dirname(at);
  return at;
}

export const freeBytes = (path) => {
  const s = statfsSync(existingAncestor(path));
  return s.bavail * s.bsize;
};

// The build tree is only ever one this tool made: a lane's own checkout is never switched to another commit.
function prepareTree(repo, tree, sha) {
  if (!existsSync(tree)) {
    mkdirSync(dirname(tree), { recursive: true });
    git(repo, 'worktree', 'prune');
    git(repo, 'worktree', 'add', '-q', '--detach', tree, sha);
    writeFileSync(join(gitDir(tree), MARKER), '');
  } else {
    if (!existsSync(join(tree, '.git')) || !existsSync(join(gitDir(tree), MARKER)) || commonDir(tree) !== commonDir(repo))
      throw new Error(`${tree} is not a build tree this tool made for this repository`);
    // A killed run leaves the files its build rewrote; any other change was made by hand.
    if (existsSync(join(gitDir(tree), RUNNING))) git(tree, 'checkout', '-q', 'HEAD', '--', '.');
    const dirty = git(tree, 'status', '--porcelain', '--untracked-files=no');
    if (dirty) throw new Error(`the build tree has changes, look at them first:\n${dirty}`);
    git(tree, 'checkout', '-q', '--detach', sha);
  }
  const modules = join(tree, 'node_modules');
  if (existsSync(modules) && lstatSync(modules).isSymbolicLink()) throw new Error('node_modules in the build tree is a link; it needs its own install');
  return git(tree, 'rev-parse', 'HEAD');
}

const manifestHash = (tree) => {
  const hash = createHash('sha256');
  for (const f of ['package.json', 'package-lock.json']) if (existsSync(join(tree, f))) hash.update(readFileSync(join(tree, f)));
  return hash.digest('hex');
};

function killTree(child) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL'); // it ended on its own in between
  }
}

// Runs one command in its own process tree; only that tree is ever stopped.
function runCommand(command, { cwd, env, deadline, onStart }) {
  return new Promise((done) => {
    const child = spawn(command, { cwd, env, shell: true, stdio: 'inherit', detached: process.platform !== 'win32' });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, Math.max(0, deadline - Date.now()));
    const stop = () => killTree(child);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const finish = (code) => {
      clearTimeout(timer);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      done({ code, timedOut });
    };
    child.on('error', () => finish(1));
    child.on('exit', (code) => finish(code ?? 1));
    try {
      if (child.pid) onStart(child.pid);
    } catch (e) {
      console.error(`shared-build: could not record the build in the lock: ${e.message}`);
      killTree(child); // a build the lock does not name must not run; its exit settles the promise
    }
  });
}

const describe = (h) => (!h || h.broken ? 'unknown holder' : `${h.holder} (${h.repo} ${String(h.sha).slice(0, 10)}, since ${h.startedAt}, limit ${h.limitMinutes} min)`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function sharedBuild(opts, { env = process.env, log = console.log, free = freeBytes, pollMs = 15_000 } = {}) {
  const lockFile = defaultLockFile(env);
  if (opts.status) {
    const held = readLock(lockFile);
    log(held ? `shared-build: held by ${describe(held)}` : 'shared-build: free');
    return EXIT.ok;
  }
  const repo = resolve(opts.repo);
  const sha = git(repo, 'rev-parse', '--verify', `${opts.sha}^{commit}`);
  const name = repoName(repo);
  const tree = resolve(opts.tree || defaultTree(repo, env));
  if (inside(repo, tree) || inside(tree, repo)) throw new Error('the build tree must be outside the repository checkout');

  const lowDisk = () => {
    const bytes = free(tree);
    if (bytes >= MIN_FREE_BYTES) return false;
    log(`shared-build: REFUSED ${name} ${sha}: ${(bytes / 1024 ** 3).toFixed(1)} GB free, 10 GB needed`);
    return true;
  };
  if (lowDisk()) return EXIT.disk;

  const request = { holder: opts.holder || `pid ${process.pid}`, repo: name, sha, limitMinutes: opts.limit };
  const waitUntil = Date.now() + opts.wait * 60_000;
  let got = acquire(lockFile, request);
  while (!got.ok && Date.now() < waitUntil) {
    await sleep(pollMs);
    got = acquire(lockFile, request);
  }
  if (!got.ok) {
    log(`shared-build: BUSY, held by ${describe(got.holder)}`);
    return EXIT.busy;
  }
  if (got.tookOver) log(`shared-build: took over from ${describe(got.tookOver.holder)}: ${got.tookOver.reason}`);

  const started = Date.now();
  const deadline = started + opts.limit * 60_000;
  let built = sha;
  let prepared = false;
  const result = (status, code, why = '') => {
    log(`shared-build: ${status} repo=${name} sha=${built} seconds=${Math.round((Date.now() - started) / 1000)}${why && ` (${why})`}`);
    return code;
  };
  try {
    if (lowDisk()) return EXIT.disk;
    built = prepareTree(repo, tree, sha);
    prepared = true;
    writeFileSync(join(gitDir(tree), RUNNING), '');
    log(`shared-build: ${name} ${built} in ${tree}`);
    const run = (command) => runCommand(command, { cwd: tree, env, deadline, onStart: (pid) => addPid(lockFile, got.lock, pid) });

    const stamp = join(gitDir(tree), STAMP);
    const wanted = manifestHash(tree);
    if (existsSync(join(tree, 'package.json')) && (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== wanted)) {
      if (!opts.install) return result('FAILED', EXIT.failed, 'dependencies of this commit are not installed in the build tree; pass --install');
      rmSync(stamp, { force: true });
      const r = await run(opts.install);
      if (r.timedOut) return result('TIMEOUT', EXIT.timeout, 'during install');
      if (r.code !== 0) return result('FAILED', EXIT.failed, `install exit ${r.code}`);
      writeFileSync(stamp, wanted);
    }
    for (const command of opts.run) {
      const r = await run(command);
      if (r.timedOut) return result('TIMEOUT', EXIT.timeout, command);
      if (r.code !== 0) return result('FAILED', EXIT.failed, `${command} exit ${r.code}`);
    }
    return result('OK', EXIT.ok);
  } finally {
    try {
      // The tree was clean before the build, so what differs now the build wrote itself.
      if (prepared && git(tree, 'status', '--porcelain', '--untracked-files=no')) {
        git(tree, 'checkout', '-q', 'HEAD', '--', '.');
        log('shared-build: put back the tracked files the build rewrote');
      }
      if (prepared) rmSync(join(gitDir(tree), RUNNING), { force: true });
    } finally {
      release(lockFile, got.lock);
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = await sharedBuild(parseArgs(process.argv.slice(2)));
  } catch (e) {
    console.error(`shared-build: ${e.message}\n${USAGE}`);
    process.exitCode = EXIT.usage;
  }
}
