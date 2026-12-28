#!/usr/bin/env node
/**
 * Stop when data shrinks: repository data compared with a base commit.
 *
 *   node scripts/checks/data-shrink.mjs [--repo <path>] [--config <file.json>] [--base <ref>] [--merge-base] [--dir <dir>]...
 *        [--ext .json] [--module <file.ts>]... [--allow-loss <path-substring>]... [--allow-file <file.json>] [--json]
 *
 * For every data file changed against the base: each value the base had must still be there and not empty.
 * A data file that was deleted or renamed away fails unless a new file has the same content.
 * Exit 0 nothing lost, 1 something lost, 2 the check itself could not run (never to be read as a pass).
 * Removal on purpose goes into the allow-file: { "entries": [{ "file", "entry", "reason", "ruling"? }] }.
 * Config keys and their defaults are listed in docs/DATA-SHRINK.md.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLeafCompare, DEFAULTS } from '../lib/nonEmptyLeaves.mjs';

const many = (args, name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const one = (args, name) => many(args, name).at(-1);
const FLAGS = new Set(['repo', 'config', 'base', 'merge-base', 'dir', 'ext', 'module', 'allow-loss', 'allow-file', 'json']);

const CONFIG_KEYS = new Set(['base', 'mergeBase', 'dirs', 'ext', 'modules', 'alsoGone', 'skip', 'allowFile', 'requireReason', 'shortened', ...Object.keys(DEFAULTS)]);

/** An allow entry names a whole path or a whole part of one: `rows[id=7].` or `rows`, never a label cut short (that would also allow id=70). */
function underEntry(p, entry) {
  const e = entry.replace(/\.$/, '');
  if (e.split('[').length !== e.split(']').length) return false;
  return p === e || (p.startsWith(e) && (p[e.length] === '.' || p[e.length] === '['));
}

export function readSettings(args, cwd = process.cwd()) {
  // a mistyped flag must not quietly compare something else
  for (const a of args) if (a.startsWith('--') && !FLAGS.has(a.slice(2))) throw new Error(`unknown option ${a}`);
  const repo = path.resolve(cwd, one(args, 'repo') ?? '.');
  const configFile = one(args, 'config');
  const config = configFile ? JSON.parse(readFileSync(path.resolve(repo, configFile), 'utf8')) : {};
  // and so must a mistyped key: its default would apply without a word
  for (const k of Object.keys(config)) if (!CONFIG_KEYS.has(k)) throw new Error(`unknown config key ${k}`);
  const dirs = (many(args, 'dir').length ? many(args, 'dir') : (config.dirs ?? [])).map((d) => d.replace(/[\\/]+$/, ''));
  const modules = [...(config.modules ?? []), ...many(args, 'module')];
  if (dirs.length === 0 && modules.length === 0) throw new Error('nothing to check: give --dir, --module or a config that names them');
  const allowFile = one(args, 'allow-file') ?? config.allowFile ?? null;
  return {
    ...config,
    repo,
    base: one(args, 'base') ?? config.base ?? 'origin/main',
    mergeBase: args.includes('--merge-base') || config.mergeBase === true,
    dirs,
    modules,
    /** Directories where a deleted file fails, although its changes are not compared. */
    alsoGone: config.alsoGone ?? [],
    /** Files that are replaced as a whole by design (rotating snapshots): not compared, but still reported when changed. */
    skip: config.skip ?? [],
    ext: one(args, 'ext') ?? config.ext ?? '.json',
    allowLoss: many(args, 'allow-loss'),
    allowEntries: allowFile ? JSON.parse(readFileSync(path.resolve(repo, allowFile), 'utf8')).entries : [],
    requireReason: config.requireReason === true,
    json: args.includes('--json'),
  };
}

/** Exported values of a data module as plain JSON; functions drop out, Sets and Maps become arrays. */
const plain = (namespace) =>
  JSON.parse(JSON.stringify({ ...namespace }, (_, v) => (v instanceof Set ? [...v] : v instanceof Map ? Object.fromEntries(v) : v instanceof RegExp ? String(v) : v)));

/** Loads one version of a module from its text. A module that imports other files cannot be loaded this way and fails the check. */
async function loadModule(text, name) {
  const dir = mkdtempSync(path.join(tmpdir(), 'data-shrink-'));
  try {
    const file = path.join(dir, path.basename(name).replace(/\.tsx?$/, '.mts').replace(/\.js$/, '.mjs'));
    writeFileSync(file, text);
    return plain(await import(pathToFileURL(file).href));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function checkDataShrink(s) {
  const git = (...a) => execFileSync('git', a, { cwd: s.repo, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const list = (...a) => git(...a).split('\0').filter(Boolean);
  const top = realpathSync(git('rev-parse', '--show-toplevel').trim());
  if (top !== realpathSync(s.repo)) throw new Error('--repo must be the top folder of the repository');
  git('rev-parse', '--verify', `${s.base}^{commit}`);
  const base = s.mergeBase ? git('merge-base', s.base, 'HEAD').trim() : s.base;
  // a listed folder that neither side has would be checked by nobody
  for (const d of [...s.dirs, ...s.alsoGone]) {
    if (!existsSync(path.join(s.repo, d)) && !list('ls-tree', '-z', '--name-only', base, '--', d).length) throw new Error(`folder not found on either side: ${d}`);
  }
  const { compareLeaves } = createLeafCompare(s);
  const at = (f) => git('show', `${base}:${f}`);
  const work = (f) => readFileSync(path.join(s.repo, f), 'utf8');
  const parse = (text) => {
    try {
      return { value: JSON.parse(text) };
    } catch (error) {
      return { error: error.message };
    }
  };
  const covered = (f, p) =>
    s.allowLoss.some((a) => p.includes(a)) ||
    s.allowEntries.some((e) => e.file === f && e.entry && underEntry(p, e.entry) && (!s.requireReason || (String(e.reason ?? '').trim() && String(e.ruling ?? '').trim())));
  const wholeFileAllowed = (f) =>
    s.allowEntries.some((e) => e.file === f && !e.entry && String(e.reason ?? '').trim() && (!s.requireReason || String(e.ruling ?? '').trim()));

  const report = [];
  const notes = [];
  const compare = (file, before, after, extra = {}) => {
    const c = compareLeaves(before, after);
    const lost = c.lost.filter((p) => !covered(file, p));
    report.push({
      file,
      ...extra,
      resolvedNotFound: c.resolvedNotFound,
      before: c.before,
      after: c.after,
      lostCount: lost.length,
      lostSample: lost.slice(0, 5),
      lost,
      shortened: c.shortened.filter((x) => !covered(file, x.path)),
      changed: c.changed,
      relabeled: c.relabeled,
      renamed: c.renamed.map((p, i) => ({ ...p, by: c.renamedBy[i] })),
      // a deleted file has nothing after it: only the listed losses count
      ok: lost.length === 0 && (extra.deleted || c.after >= c.before - (c.lost.length - lost.length)),
    });
  };

  const changed = s.dirs.length ? list('diff', '-z', '--name-only', '--no-renames', '--diff-filter=M', base, '--', ...s.dirs).filter((f) => f.endsWith(s.ext)) : [];
  for (const f of changed) {
    if (!existsSync(path.join(s.repo, f))) continue;
    if (s.skip.includes(f)) {
      notes.push(`${f}: changed, not compared (listed in skip)`);
      continue;
    }
    const before = parse(at(f));
    if (before.error) {
      // a base that was already broken holds nothing to lose, but the reader is told
      notes.push(`${f}: the base version is not readable JSON, not compared`);
      continue;
    }
    const after = parse(work(f));
    if (after.error) report.push({ file: f, error: `not readable: ${after.error}`, ok: false });
    else compare(f, before.value, after.value);
  }

  const goneDirs = [...new Set([...s.dirs, ...s.alsoGone, ...s.modules])];
  const gone = list('diff', '-z', '--name-only', '--no-renames', '--diff-filter=D', base, '--', ...goneDirs);
  const added = gone.length
    ? [...list('diff', '-z', '--name-only', '--no-renames', '--diff-filter=A', base, '--', ...goneDirs), ...list('ls-files', '-z', '--others', '--exclude-standard', '--', ...goneDirs)]
    : [];
  const asText = (text) => {
    const p = parse(text);
    return p.error ? undefined : JSON.stringify(p.value);
  };
  const fresh = added.map((f) => ({ blob: git('hash-object', '--', f).trim(), json: f.endsWith('.json') ? asText(work(f)) : undefined }));
  for (const f of gone) {
    const blob = git('rev-parse', `${base}:${f}`).trim();
    const parsed = f.endsWith('.json') ? parse(at(f)) : { error: 'not JSON' };
    const same = fresh.findIndex((x) => x.blob === blob || (!parsed.error && x.json === JSON.stringify(parsed.value)));
    if (same > -1) {
      fresh.splice(same, 1);
      continue;
    }
    if (wholeFileAllowed(f)) continue;
    if (parsed.error || !s.dirs.some((d) => f.startsWith(`${d}/`)) || !f.endsWith(s.ext)) report.push({ file: f, deleted: true, ok: false });
    else compare(f, parsed.value, {}, { deleted: true });
  }

  const touched = s.modules.length ? new Set(list('diff', '-z', '--name-only', '--no-renames', '--diff-filter=M', base, '--', ...s.modules)) : new Set();
  for (const f of s.modules) {
    // a listed file that neither side has would be checked by nobody
    if (!existsSync(path.join(s.repo, f)) && !gone.includes(f) && !list('ls-tree', '-z', '--name-only', base, '--', f).length) throw new Error(`module not found on either side: ${f}`);
    if (!touched.has(f)) continue;
    const before = await loadModule(at(f), f);
    compare(f, before, await loadModule(work(f), f));
  }

  const bad = report.filter((r) => r.error || !r.ok);
  return {
    base,
    checked: report.length,
    changedFiles: changed.length + touched.size,
    goneFiles: gone.length,
    notes,
    relabeled: report.filter((r) => r.relabeled).map((r) => ({ file: r.file, count: r.relabeled })),
    renamed: report.flatMap((r) => (r.renamed ?? []).map((p) => ({ file: r.file, ...p }))),
    resolvedNotFound: report.filter((r) => r.resolvedNotFound).map((r) => ({ file: r.file, count: r.resolvedNotFound })),
    shortened: report.flatMap((r) => (r.shortened ?? []).map((x) => ({ file: r.file, ...x }))),
    regressions: bad,
  };
}

export function formatReport(r) {
  const cut = (v) => (String(v).length > 60 ? `${String(v).slice(0, 60)}…` : String(v));
  const lines = [`data-shrink: base=${r.base}; changed files ${r.changedFiles}, deleted or renamed ${r.goneFiles}, failing ${r.regressions.length}`, ...r.notes.map((n) => `note: ${n}`)];
  if (r.relabeled.length) lines.push(`matched by content after a key was added (no loss): ${r.relabeled.map((x) => `${x.file} ${x.count}`).join('; ')}`);
  if (r.renamed.length) lines.push(`renamed keys, every old field kept (no loss; please read each pair): ${r.renamed.length}`);
  r.renamed.forEach((p, i) => lines.push(`${i + 1}. ${cut(p.from)} -> ${cut(p.to)}  (${p.file} ${p.array}; same ${p.by.slice(0, 2).map((b) => `${b.path}=${cut(b.value)}`).join(', ')})`));
  if (r.resolvedNotFound.length) lines.push(`open items resolved and removed (no loss): ${r.resolvedNotFound.map((x) => `${x.file} ${x.count}`).join('; ')}`);
  if (r.shortened.length) lines.push('texts much shorter than before (listed for a reader, not a failure):', ...r.shortened.map((x) => `  ${x.file} ${x.path}: ${x.from} -> ${x.to} characters`));
  for (const b of r.regressions) {
    if (b.error) lines.push(`[FAILED] ${b.file}: ${b.error}`);
    else {
      lines.push(`[FAILED] ${b.file}: ${b.deleted ? 'deleted or renamed' : `values ${b.before} -> ${b.after}`}${b.lost ? `, lost ${b.lost.length}` : ''}`);
      for (const p of b.lost ?? []) lines.push(`  ${p}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const settings = readSettings(process.argv.slice(2));
  const result = await checkDataShrink(settings);
  console.log(settings.json ? JSON.stringify(result, null, 1) : formatReport(result));
  process.exitCode = result.regressions.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`data-shrink could not run: ${error.message}`);
    process.exitCode = 2;
  });
}
