// One build at a time on one workstation, whatever the repository. The lock is a file in the home directory that names the
// holder, its process ids, the start and the time limit. It is freed when the holder is gone: no listed process is alive, the
// machine restarted since the start, or the limit passed long ago (a runner kills its own build at the limit).
import { linkSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { homedir, uptime } from 'node:os';
import { join } from 'node:path';

export const GRACE_MS = 10 * 60_000;
const GUARD_STALE_MS = 60_000;

export const defaultLockFile = (env = process.env) => env.BUILD_LOCK_FILE || join(homedir(), '.build-lock');

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const system = () => ({ now: Date.now(), bootedAt: Date.now() - uptime() * 1000, alive: pidAlive });

export function readLock(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const lock = JSON.parse(text);
    if (lock && Array.isArray(lock.pids)) return lock;
  } catch {
    // Not ours to read: reported below as broken.
  }
  return { broken: true };
}

/** Why the holder counts as gone, or null while it holds the lock. */
export function goneReason(lock, sys = system()) {
  if (lock.broken) return 'the lock file is unreadable';
  const started = Date.parse(lock.startedAt);
  if (!(started >= sys.bootedAt - GUARD_STALE_MS)) return 'the machine restarted since it started';
  if (!lock.pids.some((pid) => sys.alive(pid))) return 'its processes are gone';
  if (sys.now > started + lock.limitMinutes * 60_000 + GRACE_MS) return 'its time limit passed long ago';
  return null;
}

// Written in full beside the target first, then linked into place: a reader never sees half a lock.
function createExclusive(file, lock) {
  const draft = `${file}.draft-${process.pid}`;
  writeFileSync(draft, JSON.stringify(lock));
  try {
    linkSync(draft, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    rmSync(draft, { force: true });
  }
}

// Only one caller at a time may remove a dead holder's lock, so nobody removes a lock made a moment ago.
function removeIfGone(file, sys) {
  const guard = `${file}.takeover`;
  try {
    writeFileSync(guard, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try {
      if (Date.now() - statSync(guard).mtimeMs > GUARD_STALE_MS) rmSync(guard, { force: true });
    } catch (gone) {
      if (gone.code !== 'ENOENT') throw gone;
    }
    return null;
  }
  try {
    const holder = readLock(file);
    const reason = holder && goneReason(holder, sys);
    if (!reason) return null;
    rmSync(file, { force: true });
    return { holder, reason };
  } finally {
    rmSync(guard, { force: true });
  }
}

export function acquire(file, { holder, repo, sha, limitMinutes, pid = process.pid }, sys = system()) {
  const lock = { holder, repo, sha, pids: [pid], startedAt: new Date(sys.now).toISOString(), limitMinutes };
  if (createExclusive(file, lock)) return { ok: true, lock };
  const tookOver = removeIfGone(file, sys);
  if (createExclusive(file, lock)) return { ok: true, lock, tookOver };
  return { ok: false, holder: readLock(file) };
}

const isOurs = (held, lock) => held && !held.broken && held.pids[0] === lock.pids[0] && held.startedAt === lock.startedAt;

/** Records the build's own process id, so a build that outlives its runner still holds the lock. */
export function addPid(file, lock, pid) {
  if (!isOurs(readLock(file), lock)) return;
  lock.pids = [lock.pids[0], pid];
  const draft = `${file}.draft-${process.pid}`;
  writeFileSync(draft, JSON.stringify(lock));
  renameSync(draft, file);
}

export function release(file, lock) {
  if (!isOurs(readLock(file), lock)) return false;
  rmSync(file, { force: true });
  return true;
}

const describeHolder = (h) => (!h || h.broken ? 'an unknown holder' : `${h.holder} (${h.repo} ${String(h.sha).slice(0, 10)}, since ${h.startedAt})`);

export class BuildBusy extends Error {}

/** Runs fn(onStart) holding the machine's build lock; onStart(pid) records the build's own process. Waits while another build runs. */
export async function withBuildLock(request, fn, { env = process.env, waitMs = 0, pollMs = 15_000, log = () => {} } = {}) {
  const file = defaultLockFile(env);
  const until = Date.now() + waitMs;
  let got = acquire(file, request);
  if (!got.ok && Date.now() < until) log(`build lock: waiting, held by ${describeHolder(got.holder)}`);
  while (!got.ok && Date.now() < until) {
    await new Promise((r) => setTimeout(r, pollMs));
    got = acquire(file, request);
  }
  if (!got.ok) throw new BuildBusy(`another build holds the lock: ${describeHolder(got.holder)}`);
  try {
    return await fn((pid) => addPid(file, got.lock, pid));
  } finally {
    release(file, got.lock);
  }
}
