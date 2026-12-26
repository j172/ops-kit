// Host side of static-deploy.mjs (DEPLOY-SHARED-07). Sent over ssh on stdin, with `main({...})` appended by the client; also run so in the tests
// against a throwaway HOME. It reads and writes only: <HOME>/<web_root> (files of the build's list, never a protected name) and <HOME>/<state_dir>.
// It deletes NOTHING: the web folder is shared with other sites.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// A path the client may name: relative, forward slashes, no dot segments, no control characters.
const safePath = (p) => typeof p === 'string' && p.length > 0 && !/[\\\x00-\x1f]/.test(p) && !p.startsWith('/') && !/^[A-Za-z]:/.test(p)
  && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

// Never written, whatever the build holds: names of the other sites and of the server's own files.
const protectedPath = (p, rules) => {
  const top = p.split('/')[0].toLowerCase();
  const base = p.split('/').pop().toLowerCase();
  return rules.dirs.includes(top) && p.includes('/') ? true
    : rules.dirs.includes(p.toLowerCase()) || rules.names.some((re) => new RegExp(re, 'i').test(base)) || (rules.paths || []).some((re) => new RegExp(re, 'i').test(p));
};

// 1 assets a page points to, 2 everything else, 3 page data and pages, 4 the entry files.
const stageOf = (p) => {
  if (p === 'index.html' || p === 'sw.js' || p === 'sitemap.xml') return 4;
  if (p.startsWith('_next/static/') || /\.(woff2?|ttf|otf|png|jpe?g|webp|avif|gif|svg|ico|mp4|webm|mp3|pdf)$/i.test(p)) return 1;
  return /\.(html|txt)$/i.test(p) ? 3 : 2;
};
const ordered = (list) => [...list].sort((a, b) => stageOf(a) - stageOf(b) || (a < b ? -1 : a > b ? 1 : 0));

// A link inside the web folder could lead into another site: no existing part of a target may be one.
const throughLink = (root, p) => {
  let at = root;
  for (const part of p.split('/')) {
    at = path.join(at, part);
    let st;
    try { st = fs.lstatSync(at); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
    if (st.isSymbolicLink()) return true;
  }
  return false;
};

function plan(web, files, rules) {
  const out = { create: [], change: [], same: 0, refused: [] };
  for (const [p, want] of Object.entries(files)) {
    // a protected name stops the whole run, it is not merely left out
    if (!safePath(p) || !/^[0-9a-f]{64}$/.test(want) || protectedPath(p, rules) || throughLink(web, p)) { out.refused.push(p); continue; }
    const target = path.join(web, p);
    let st = null;
    try { st = fs.statSync(target); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
    if (!st) out.create.push(p);
    else if (!st.isFile()) out.refused.push(p);
    else if (sha256(target) === want) out.same++;
    else out.change.push(p);
  }
  out.create = ordered(out.create);
  out.change = ordered(out.change);
  return out;
}

// Every folder made here is 0755: the host's umask would leave it group-writable or closed.
const mkdirs = (dir) => {
  if (fs.existsSync(dir)) return;
  mkdirs(path.dirname(dir));
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o755);
};

// Written beside the target, then renamed: a reader never sees half a file.
const put = (from, target, id) => {
  mkdirs(path.dirname(target));
  const tmp = `${target}.tmp-${id}`;
  fs.copyFileSync(from, tmp);
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, target);
};

function apply({ web, state, files, rules, id, sha }) {
  const incoming = path.join(state, 'incoming', id);
  const p = plan(web, files, rules);
  if (p.refused.length) return { ok: false, error: `refused paths: ${p.refused.slice(0, 5).join(', ')}` };
  const todo = ordered([...p.create, ...p.change]);
  // everything staged must be what the build holds, before the first write
  const bad = todo.filter((f) => { try { return sha256(path.join(incoming, f)) !== files[f]; } catch { return true; } });
  if (bad.length) return { ok: false, error: `staged files missing or different (${bad.length}): ${bad.slice(0, 5).join(', ')}` };
  const backup = path.join(state, 'backups', id);
  for (const f of p.change) {
    fs.mkdirSync(path.dirname(path.join(backup, 'files', f)), { recursive: true });
    fs.copyFileSync(path.join(web, f), path.join(backup, 'files', f));
  }
  fs.mkdirSync(backup, { recursive: true });
  // the marker stands as long as this run works on the web folder or the state
  const marker = path.join(backup, 'writing');
  fs.writeFileSync(marker, String(process.pid));
  try {
    // the record exists before the first write, so a run that dies half way can be taken back; never half a file
    const record = path.join(backup, 'record.json');
    fs.writeFileSync(`${record}.tmp`, JSON.stringify({ id, sha, at: new Date().toISOString(), changed: p.change, created: p.create }, null, 1));
    fs.renameSync(`${record}.tmp`, record);
    let written = 0;
    let pagesWritten = false;
    let current = '';
    try {
      for (const f of todo) {
        current = f;
        put(path.join(incoming, f), path.join(web, f), id);
        written++;
        if (stageOf(f) >= 3) pagesWritten = true;
      }
    } catch (e) {
      const tmp = `${current}.tmp-${id}`;
      const left = fs.existsSync(path.join(web, tmp)) ? `; left in the web folder: ${tmp}` : '';
      return { ok: false, error: `stopped after ${written} of ${todo.length} files: ${e.message}${left}`, id, written, pagesWritten };
    }
    const wrong = todo.filter((f) => sha256(path.join(web, f)) !== files[f]);
    if (wrong.length) return { ok: false, error: `after writing, different (${wrong.length}): ${wrong.slice(0, 5).join(', ')}`, id, written, pagesWritten };
    fs.writeFileSync(path.join(state, 'manifest.json'), JSON.stringify({ id, sha, files }, null, 1));
  } finally {
    fs.rmSync(marker, { force: true });
  }
  return { ok: true, id, written: todo.length, created: p.create.length, changed: p.change.length, same: p.same };
}

const recordOf = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, id, 'record.json'), 'utf8'));
const runIds = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, 'record.json'))).sort() : []);

// The runs of the newest release, oldest first: a retry is one more run with the same sha and nothing else between.
const newestRelease = (dir) => {
  const ids = runIds(dir);
  const group = [];
  let sha;
  while (ids.length) {
    const id = ids.pop();
    const r = recordOf(dir, id);
    if (group.length && r.sha !== sha) break;
    sha = r.sha;
    group.unshift(id);
  }
  return { sha, ids: group };
};

// Without an id: every run of the newest release. With one: that run only.
const target = (dir, id) => {
  if (!id) return newestRelease(dir).ids;
  return /^[a-z0-9-]+$/.test(id) && fs.existsSync(path.join(dir, id, 'record.json')) ? [id] : [];
};

// A run that gave no answer may still be writing: its process number stays in `writing` until it ends.
const stillWriting = (dir, id) => {
  let pid;
  try { pid = Number(fs.readFileSync(path.join(dir, id, 'writing'), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
};

// The way back: the overwritten files return, entry files and pages first. Files that were new stay.
function back({ web, state, id }) {
  const dir = path.join(state, 'backups');
  const ids = target(dir, id);
  if (!ids.length) return { ok: false, error: 'no such backup' };
  const busy = ids.find((n) => stillWriting(dir, n));
  if (busy) {
    const marker = path.join(dir, busy, 'writing');
    return { ok: false, busy: true, error: `run ${busy} looks still writing on the host (process ${fs.readFileSync(marker, 'utf8')}); nothing was restored. Try again when it has ended; if that process is not this upload, delete ${marker}` };
  }
  const last = ids[ids.length - 1];
  // the first run that names a file decides: overwritten there = its copy returns, new there = it stays
  const from = new Map();
  const created = new Set();
  for (const n of ids) {
    const r = recordOf(dir, n);
    for (const f of r.changed) if (!from.has(f) && !created.has(f)) from.set(f, path.join(dir, n, 'files', f));
    for (const f of r.created) if (!from.has(f)) created.add(f);
  }
  const todo = ordered([...from.keys()]).reverse();
  if (todo.some((f) => !safePath(f) || throughLink(web, f))) return { ok: false, error: 'refused path in the record' };
  const marker = path.join(dir, last, 'writing');
  fs.writeFileSync(marker, String(process.pid));
  try {
    for (const f of todo) put(from.get(f), path.join(web, f), `back-${last}`);
  } finally {
    fs.rmSync(marker, { force: true });
  }
  const wrong = todo.filter((f) => sha256(path.join(web, f)) !== sha256(from.get(f)));
  if (wrong.length) return { ok: false, error: `after the way back, different (${wrong.length}): ${wrong.slice(0, 5).join(', ')}` };
  // the state file says what is live now
  const manifestFile = path.join(state, 'manifest.json');
  if (fs.existsSync(manifestFile)) {
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    for (const f of todo) m.files[f] = sha256(path.join(web, f));
    fs.writeFileSync(manifestFile, JSON.stringify({ ...m, rolledBack: last }, null, 1));
  }
  return { ok: true, id: last, runs: ids, restored: todo.length, leftInPlace: [...created] };
}

function main(input) {
  const home = process.env.HOME;
  let result;
  try {
    for (const rel of [input.web_root, input.state_dir]) if (!safePath(rel)) throw new Error('web_root and state_dir must be relative to HOME');
    const web = path.join(home, input.web_root);
    const state = path.join(home, input.state_dir);
    if (!fs.existsSync(web) || (state + path.sep).startsWith(web + path.sep)) throw new Error('web folder missing, or the state folder lies inside it');
    const backups = path.join(state, 'backups');
    if (input.op === 'plan') {
      const newest = newestRelease(backups);
      result = { ok: true, ...plan(web, input.files, input.protected), earlier: newest.sha === input.sha ? newest.ids : [] };
    } else if (input.op === 'target') {
      const ids = target(backups, input.id);
      result = ids.length ? { ok: true, ids } : { ok: false, error: 'no such backup' };
    }
    else if (input.op === 'stage') { fs.mkdirSync(path.join(state, 'incoming', input.id), { recursive: true }); result = { ok: true }; }
    else if (input.op === 'apply') result = apply({ web, state, files: input.files, rules: input.protected, id: input.id, sha: input.sha });
    else if (input.op === 'back') result = back({ web, state, id: input.id });
    else result = { ok: false, error: 'unknown op' };
  } catch (e) {
    result = { ok: false, error: e.message };
  }
  console.log('RESULT ' + JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}

if (typeof module !== 'undefined') module.exports = { mkdirs };
