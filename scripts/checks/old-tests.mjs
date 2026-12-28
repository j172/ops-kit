#!/usr/bin/env node
/**
 * Old tests changed without permission: test files that existed at the merge base and are changed, renamed or deleted.
 *
 *   node scripts/checks/old-tests.mjs --repo-name <name> --writer <lane> --allow <folder|file.json>...
 *        [--repo <path>] [--main origin/main] [--head HEAD] [--tests <regex>] [--today YYYY-MM-DD]
 *
 * It reads commits, so it does not matter whether a line was changed by an editor, a command, a script or a merge.
 * A line that the main branch changed the same way is no change. Exit 0 all permitted, 1 stopped, 2 could not run
 * (never to be read as a pass). The permission form is in docs/OLD-TESTS.md.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TESTS = String.raw`(^|/)(tests?|__tests__)/|\.(test|spec)\.[cm]?[jt]sx?$`;
const FLAGS = new Set(['repo', 'repo-name', 'writer', 'allow', 'main', 'head', 'tests', 'today']);

export function readSettings(args) {
  const got = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i].slice(2);
    // a mistyped or bare option must not quietly check something else
    if (!args[i].startsWith('--') || !FLAGS.has(name)) throw new Error(`unknown option ${args[i]}`);
    if (args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new Error(`${args[i]} needs a value`);
    (got[name] ??= []).push(args[i + 1]);
  }
  for (const name of ['repo-name', 'writer', 'allow']) if (!got[name]) throw new Error(`--${name} is required`);
  const one = (name, fallback) => got[name]?.at(-1) ?? fallback;
  return {
    repo: path.resolve(one('repo', '.')),
    repoName: one('repo-name'),
    writer: one('writer'),
    allow: got.allow,
    main: one('main', 'origin/main'),
    head: one('head', 'HEAD'),
    tests: new RegExp(one('tests', TESTS)),
    // the dates in permissions are Taiwan dates
    today: one('today', new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)),
  };
}

export function readPermissions(sources) {
  const files = sources.flatMap((s) =>
    statSync(s).isDirectory() ? readdirSync(s).filter((f) => f.endsWith('.json')).map((f) => path.join(s, f)) : [s]);
  return files.map((file) => {
    let p;
    try {
      p = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`permission file ${path.basename(file)} is not readable JSON: ${error.message}`);
    }
    return { ...p, from: path.basename(file) };
  });
}

/** Why one permission row does not count; null when it does. */
function refusal(p, row, s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.until ?? '')) return 'has no until date';
  if (p.until < s.today) return `expired on ${p.until}`;
  if (p.writer !== s.writer) return `is for writer ${p.writer}`;
  if (!String(p.by ?? '').trim()) return 'does not say who approved it';
  if (!Number.isInteger(row.maxChanged) || row.maxChanged < 1) return 'has no maxChanged';
  return null;
}

export function checkOldTests(s, permissions) {
  const git = (...a) => execFileSync('git', ['-c', 'core.quotepath=off', ...a], { cwd: s.repo, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const commit = (ref) => git('rev-parse', '--verify', `${ref}^{commit}`).trim();
  const main = commit(s.main);
  const head = commit(s.head);
  const base = git('merge-base', main, head).trim();
  const blob = (ref, f) => git('ls-tree', ref, '--', f).split(/\s+/)[2] ?? null;
  /** Hunks of one file against the base, as { removed, added } lines. */
  const hunks = (ref, f) => {
    const out = [];
    for (const line of git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '-U0', base, ref, '--', f).split('\n')) {
      if (line.startsWith('@@')) out.push({ removed: [], added: [] });
      else if (out.length && line.startsWith('-')) out.at(-1).removed.push(line.slice(1));
      else if (out.length && line.startsWith('+')) out.at(-1).added.push(line.slice(1));
    }
    return out;
  };
  /** Lines changed by the head that the main branch did not change the same way. */
  const count = (f) => {
    const theirs = { removed: new Map(), added: new Map() };
    for (const h of hunks(main, f)) for (const side of ['removed', 'added']) for (const l of h[side]) theirs[side].set(l, (theirs[side].get(l) ?? 0) + 1);
    const own = (side, l) => {
      const left = theirs[side].get(l) ?? 0;
      if (left) theirs[side].set(l, left - 1);
      return !left;
    };
    const ours = hunks(head, f);
    // binary files and mode changes have no lines: count them as one
    if (ours.length === 0) return 1;
    return ours.reduce((n, h) => n + Math.max(h.removed.filter((l) => own('removed', l)).length, h.added.filter((l) => own('added', l)).length), 0);
  };

  const parts = git('diff', '-z', '--name-status', '--no-renames', base, head).split('\0');
  const changed = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [status, file] = [parts[i], parts[i + 1]];
    if (status === 'A' || !s.tests.test(file) || blob(head, file) === blob(main, file)) continue;
    const lines = count(file);
    if (lines === 0) continue;
    const rows = permissions
      .filter((p) => p.repo === s.repoName)
      .flatMap((p) => (p.files ?? []).filter((row) => row.path === file).map((row) => ({ p, row, why: refusal(p, row, s) })));
    // the largest valid permission, not their sum: an old one that has not expired must not add room
    const best = rows.filter((r) => !r.why).sort((a, b) => b.row.maxChanged - a.row.maxChanged)[0];
    const stopped = !best
      ? (rows.length ? rows.map((r) => `${r.p.from} ${r.why}`).join('; ') : 'no permission names this file')
      : lines > best.row.maxChanged ? `${lines} changed lines, ${best.p.from} allows ${best.row.maxChanged}` : null;
    changed.push({ file, deleted: status === 'D', lines, permission: stopped ? null : best.p.from, stopped });
  }
  return { base, head, changed };
}

export function formatReport(r, s) {
  const stopped = r.changed.filter((c) => c.stopped);
  return [
    `old-tests: ${r.base.slice(0, 12)}..${r.head.slice(0, 12)}, writer ${s.writer}; old test files changed ${r.changed.length}, stopped ${stopped.length}`,
    ...r.changed.map((c) => `${c.stopped ? '[STOP]' : '[ok]  '} ${c.file}: ${c.deleted ? 'deleted or renamed, ' : ''}${c.lines} line(s); ${c.stopped ?? c.permission}`),
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const settings = readSettings(process.argv.slice(2));
    const result = checkOldTests(settings, readPermissions(settings.allow));
    console.log(formatReport(result, settings));
    process.exitCode = result.changed.some((c) => c.stopped) ? 1 : 0;
  } catch (error) {
    console.error(`old-tests could not run: ${error.message}`);
    process.exitCode = 2;
  }
}
