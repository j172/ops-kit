#!/usr/bin/env node
// Is what was decided actually being done? One table a day: KEPT / BROKEN / CANNOT READ, each row naming its decision and proof.
// Read only (no model call, no secrets file; it runs git, gh and, on Windows, PowerShell's scheduled-task query).
// What to check lives in a config kept OUTSIDE this repository; see docs/RULE-CHECK.md.
//   node scripts/ops/rule-check.mjs --config <file.json>
// Exit: 0 all kept, 1 something broken, 3 something could not be read (and nothing broken), 2 the run itself failed or is stopped.
// A source that cannot be read is never counted as kept. After two failed runs in a row it stops until <out>.failures is removed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const KEPT = 'KEPT';
export const BROKEN = 'BROKEN';
export const UNREAD = 'CANNOT READ';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const MAX_SHOWN = 8;

class Unread extends Error {}

const shown = (list) => list.slice(0, MAX_SHOWN).join('; ') + (list.length > MAX_SHOWN ? `; and ${list.length - MAX_SHOWN} more` : '');
const result = (bad, okText) => (bad.length ? { state: BROKEN, proof: `${bad.length}: ${shown(bad)}` } : { state: KEPT, proof: okText });

/** The local calendar date (YYYY-MM-DD) of a moment, at the configured offset from UTC. */
export const localDate = (ms, offsetHours) => new Date(ms + offsetHours * HOUR).toISOString().slice(0, 10);

function resolvePath(ctx, p) {
  if (typeof p !== 'string' || !p) throw new Unread('a path is missing in the config');
  const filled = p.replaceAll('{date}', ctx.today).replaceAll('{yesterday}', ctx.yesterday);
  return /^~[\\/]/.test(filled) ? path.join(ctx.home, filled.slice(2)) : path.resolve(ctx.base, filled);
}

function read(ctx, p) {
  const file = resolvePath(ctx, p);
  try {
    return ctx.deps.readFile(file);
  } catch {
    throw new Unread(`cannot read ${path.basename(file)}`);
  }
}

function cmd(ctx, name, args, okCodes = [0]) {
  const r = ctx.deps.exec(name, args);
  if (!okCodes.includes(r.status)) throw new Unread(`${name} failed (${r.status ?? 'not started or timed out'})`);
  return r.stdout;
}

function cmdJson(ctx, name, args) {
  const out = cmd(ctx, name, args);
  try {
    return JSON.parse(out);
  } catch {
    throw new Unread(`${name} gave no readable answer`);
  }
}

/** A draft whose title names the release it is held for: "(release 12-30)", "(12-27)". */
const HELD = /\brelease \d{2}-\d{2}\b|\(\d{2}-\d{2}\)/;

/** Yesterday's releases of one app against its slots, when finished work was waiting: open pull requests, held drafts included. */
function releases(ctx, c) {
  const lines = read(ctx, c.log).split(/\r?\n/);
  let used = 0;
  for (const l of lines) {
    const m = /^(\S+) \[([^\]]+)\] release ok\s*$/.exec(l);
    if (m && m[2] === c.app && localDate(Date.parse(m[1]) || 0, ctx.offset) === ctx.yesterday) used += 1;
  }
  const text = `${c.app}: ${used} of ${c.slots} slots used on ${ctx.yesterday}`;
  if (used >= c.slots) return { state: KEPT, proof: text };
  const all = cmdJson(ctx, 'gh', ['pr', 'list', '-R', c.repo, '--state', 'open', '--limit', '100', '--json', 'number,isDraft,title']);
  const dated = c.held ? new RegExp(c.held) : HELD;
  const open = all.filter((p) => !p.isDraft);
  const held = all.filter((p) => p.isDraft && dated.test(p.title ?? ''));
  if (!open.length && !held.length) return { state: KEPT, proof: `${text}; no open pull request or dated draft is waiting` };
  return { state: BROKEN, proof: `${text} while ${open.length} pull request(s) and ${held.length} dated draft(s) wait: ${shown([...open, ...held].map((p) => `#${p.number}`))}` };
}

/** The first table under the newest heading that starts with `section` (newest = latest "MM-DD HH:MM" in it, else the last one). */
export function newestSection(text, section) {
  const lines = text.split(/\r?\n/);
  let best = null;
  lines.forEach((l, i) => {
    const title = /^#+\s+(.*)$/.exec(l)?.[1];
    if (!title?.startsWith(section)) return;
    const stamp = /\d{2}-\d{2} \d{2}:\d{2}/.exec(title)?.[0] ?? '';
    if (!best || stamp >= best.stamp) best = { i, stamp };
  });
  if (!best) return null;
  let from = best.i + 1;
  while (from < lines.length && !lines[from].startsWith('|') && !lines[from].startsWith('#')) from += 1;
  let to = from;
  while (to < lines.length && lines[to].startsWith('|')) to += 1;
  return lines.slice(from, to).join('\n');
}

/** Markdown table rows dated later than tomorrow that give no reason. */
function planRows(ctx, c) {
  const reasonName = (c.reasonColumn ?? 'reason').toLowerCase();
  const limit = localDate(ctx.now + DAY, ctx.offset);
  const bad = [];
  let header = null;
  let seen = 0;
  const whole = read(ctx, c.file);
  const text = c.section ? newestSection(whole, c.section) : whole;
  if (text === null) throw new Unread(`no heading "${c.section}" in the plan`);
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('|')) {
      header = null;
      continue;
    }
    const cells = line.split('|').slice(1, -1).map((s) => s.trim());
    if (!header) {
      header = cells.map((s) => s.toLowerCase());
      continue;
    }
    if (cells.every((s) => /^:?-+:?$/.test(s))) continue;
    seen += 1;
    const dateAt = header.indexOf((c.dateColumn ?? 'date').toLowerCase());
    const m = /(?:(\d{4})-)?(\d{2})-(\d{2})/.exec(cells[dateAt < 0 ? 0 : dateAt] ?? '');
    if (!m) continue;
    let year = Number(m[1] ?? ctx.today.slice(0, 4));
    // A date without a year that would lie more than half a year back belongs to the next year.
    if (!m[1] && Date.parse(`${year}-${m[2]}-${m[3]}`) < ctx.now - 183 * DAY) year += 1;
    const date = `${year}-${m[2]}-${m[3]}`;
    const reasonAt = header.findIndex((h) => h.startsWith(reasonName));
    if (date > limit && !(reasonAt >= 0 && cells[reasonAt])) bad.push(`${date} ${(cells[0] ?? '').slice(0, 60)}`);
  }
  if (!seen) throw new Unread('no table row found in the plan');
  return result(bad, `${seen} rows read, none later than ${limit} without a reason`);
}

/** A tab-separated file with a header line: every row's column must match. A missing file or column is CANNOT READ. */
function tsv(ctx, c) {
  if (c.maxAgeHours) {
    let written;
    try {
      written = ctx.deps.mtime(resolvePath(ctx, c.file));
    } catch {
      throw new Unread(`cannot read ${path.basename(c.file)}`);
    }
    if (!(ctx.now - written <= c.maxAgeHours * HOUR)) return { state: BROKEN, proof: `${path.basename(c.file)} is older than ${c.maxAgeHours} h` };
  }
  const lines = read(ctx, c.file).split(/\r?\n/).filter(Boolean);
  const header = (lines.shift() ?? '').split('\t');
  const at = header.indexOf(c.column);
  if (at < 0) throw new Unread(`no column "${c.column}"`);
  const match = new RegExp(c.match);
  const rows = lines.map((l) => l.split('\t'));
  const bad = rows.filter((r) => !match.test(r[at] ?? '')).map((r) => r[0]);
  const names = new Set(rows.map((r) => r[0]));
  for (const want of c.required ?? []) if (!names.has(want)) bad.push(`${want} is not listed`);
  return result(bad, `${rows.length} rows, all as required`);
}

const USER_AGENT = /user-?agent['"]?\s*[:=,]\s*(['"`])((?:(?!\1).)+)\1/i;

/** User-Agent literals and browser names in committed code that are not the one allowed name. */
function outboundName(ctx, c) {
  const allow = (c.exceptions ?? []).map((e) => new RegExp(e));
  const bad = [];
  for (const repo of c.repos) {
    const dir = resolvePath(ctx, repo);
    const out = cmd(ctx, 'git', ['-C', dir, 'grep', '-n', '-I', '-i', '-E', 'user-?agent|Mozilla/[0-9]', c.ref ?? 'origin/main', '--', ...(c.pathspecs ?? ['*.js', '*.mjs', '*.cjs', '*.ts', '*.py', '*.sh', '*.ps1', '*.yml'])], [0, 1]);
    for (const line of out.split('\n').filter(Boolean)) {
      const m = /^[^:]+:([^:]+):(\d+):(.*)$/.exec(line);
      // A robots rule names other people's crawlers, not ours.
      if (!m || /userAgent\s*:.*\b(allow|disallow)\s*:/i.test(m[3])) continue;
      const [, file, number, text] = m;
      const name = USER_AGENT.exec(text)?.[2];
      const browser = /Mozilla\/\d/.test(text);
      if (!browser && (!name || name === c.allowed || name.includes('${'))) continue;
      const where = `${path.basename(dir)}/${file}:${number}`;
      if (!allow.some((re) => re.test(where))) bad.push(where);
    }
  }
  return result(bad, `no other User-Agent literal or browser name found in ${c.repos.length} repositories (names held in a variable, unquoted header lines and names typed in a session are not seen)`);
}

/** The newest run of one GitHub workflow is recent and did not fail. */
function ghRuns(ctx, c) {
  const runs = cmdJson(ctx, 'gh', ['run', 'list', '-R', c.repo, '--workflow', c.workflow, '--limit', '30', '--json', 'createdAt,conclusion']);
  if (!Array.isArray(runs)) throw new Unread('gh gave no list of runs');
  // A skipped run did no work, so it neither proves that the job ran nor that it failed.
  const worked = runs.filter((r) => r.conclusion !== 'skipped');
  if (!worked.length) return { state: BROKEN, proof: `${c.workflow}: ${runs.length ? 'only skipped runs' : 'no run at all'}` };
  const age = (ctx.now - Date.parse(worked[0].createdAt)) / HOUR;
  if (!(age <= c.maxAgeHours)) return { state: BROKEN, proof: `${c.workflow}: last run ${Math.round(age)} h ago (limit ${c.maxAgeHours} h)` };
  const done = worked.find((r) => r.conclusion);
  if (done && done.conclusion !== 'success') return { state: BROKEN, proof: `${c.workflow}: last finished run ${done.conclusion}` };
  return { state: KEPT, proof: `${c.workflow}: ran ${Math.round(age)} h ago` };
}

/** A Windows scheduled task ran recently and ended with 0. */
function windowsTask(ctx, c) {
  if (!/^[A-Za-z0-9 _.-]+$/.test(c.task ?? '')) throw new Unread('the task name in the config has unexpected characters');
  const script = `$i = Get-ScheduledTaskInfo -TaskName '${c.task}' -ErrorAction Stop; @{ last = $i.LastRunTime.ToUniversalTime().ToString('o'); result = $i.LastTaskResult } | ConvertTo-Json`;
  const info = cmdJson(ctx, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  const age = (ctx.now - Date.parse(info.last)) / HOUR;
  if (!(age <= c.maxAgeHours)) return { state: BROKEN, proof: `${c.task}: did not run in the last ${c.maxAgeHours} h` };
  if (info.result !== 0) return { state: BROKEN, proof: `${c.task}: ended with ${info.result}` };
  return { state: KEPT, proof: `${c.task}: ran ${Math.round(age)} h ago, result 0` };
}

/** Owner decisions older than the limit that no ticket file and no commit names. */
function decisions(ctx, c) {
  // The two shapes an owner's line takes: "- date time … | Owner | **Qn**" and "- **Qn** (owner date time …".
  // A time may be approximate ("~00:56", "20:0x"). In the column the number in bold is the decision's own; else the first one.
  const column = /^- (\d{4}-\d{2}-\d{2}) ~?(\d{2}):(\d[\dx]).*?\|\s*Owner\b[^|]*\|(.*)$/;
  const inline = /^- \*\*(Q\d+[a-z]?)\*\*\s*\(owner (\d{4}-\d{2}-\d{2}) ~?(\d{2}):(\d[\dx])/i;
  const due = [];
  let understood = 0;
  let odd = 0;
  for (const l of read(ctx, c.ledger).split(/\r?\n/)) {
    const a = column.exec(l);
    const own = a ? (/\*\*(Q\d+[a-z]?)\*\*/.exec(a[4]) ?? /\b(Q\d+[a-z]?)\b/.exec(a[4]))?.[1] : null;
    const b = own ? null : inline.exec(l);
    if (!own && !b) {
      // An owner line with a number in yet another shape is counted, so that it cannot vanish without a word.
      const date = /\d{4}-\d{2}-\d{2}/.exec(l)?.[0];
      if (date >= c.since && /^- .*(\|\s*Owner\b|\(owner\b)/i.test(l) && /\bQ\d+/.test(l)) odd += 1;
      continue;
    }
    const [date, time, q] = own ? [a[1], `${a[2]}:${a[3].replace('x', '0')}`, own] : [b[2], `${b[3]}:${b[4].replace('x', '0')}`, b[1]];
    if (date < c.since) continue;
    understood += 1;
    const at = Date.parse(`${date}T${time}:00Z`) - ctx.offset * HOUR;
    if (ctx.now - at > (c.olderThanHours ?? 48) * HOUR && !(c.noTicketNeeded ?? []).includes(q)) due.push(q);
  }
  if (!understood) throw new Unread(`no owner line since ${c.since} was understood in the ledger`);
  const found = new Set();
  const note = (text) => {
    for (const q of text.match(/\bQ\d+[a-z]?\b/g) ?? []) found.add(q);
  };
  for (const source of c.ticketDirs ?? []) {
    const dir = resolvePath(ctx, source);
    let files;
    try {
      files = ctx.deps.listFiles(dir);
    } catch {
      throw new Unread(`cannot list ${path.basename(dir)}`);
    }
    for (const f of files) note(ctx.deps.readFile(f));
  }
  for (const repo of c.repos ?? []) note(cmd(ctx, 'git', ['-C', resolvePath(ctx, repo), 'log', c.ref ?? 'origin/main', `--since=${c.since}`, '--format=%B']));
  const bad = [...new Set(due)].filter((q) => !found.has(q));
  const row = result(bad, `${new Set(due).size} decisions older than ${c.olderThanHours ?? 48} h, each named in a ticket file or a commit`);
  return odd ? { ...row, proof: `${row.proof} (${odd} owner lines in another shape were not checked)` } : row;
}

export const CHECKS = { releases, 'plan-rows': planRows, tsv, 'outbound-name': outboundName, 'gh-runs': ghRuns, 'windows-task': windowsTask, decisions };

export function runChecks(config, deps, base) {
  const offset = config.utcOffsetHours ?? 0;
  const now = deps.now().getTime();
  const ctx = { deps, base, offset, now, home: deps.home ?? os.homedir(), today: localDate(now, offset), yesterday: localDate(now - DAY, offset) };
  return config.checks.map((c) => {
    const row = { rule: c.rule ?? '(no decision named)', name: c.name ?? c.type };
    // Ten minutes for the whole run: what is left after that is reported, not waited for.
    if (deps.now().getTime() - now > 10 * 60 * 1000) return { ...row, state: UNREAD, proof: 'not checked: the time limit of 10 minutes was reached' };
    try {
      const check = Object.hasOwn(CHECKS, c.type) ? CHECKS[c.type] : null;
      if (!check) throw new Unread(`unknown check type "${c.type}"`);
      return { ...row, ...check(ctx, c) };
    } catch (e) {
      // Anything that goes wrong inside one check is that row's CANNOT READ; the other rows still run.
      return { ...row, state: UNREAD, proof: e instanceof Unread ? e.message : `error (${e?.name ?? 'unknown'})` };
    }
  });
}

export function table(rows, stamp) {
  const cell = (s) => String(s).replace(/\|/g, '/').replace(/\s+/g, ' ');
  const count = (state) => rows.filter((r) => r.state === state).length;
  return [
    `# Rule check ${stamp}`,
    '',
    `${count(BROKEN)} broken, ${count(UNREAD)} cannot be read, ${count(KEPT)} kept.`,
    '',
    '| State | Decision | Check | Proof |',
    '|---|---|---|---|',
    ...[BROKEN, UNREAD, KEPT].flatMap((s) => rows.filter((r) => r.state === s)).map((r) => `| ${r.state} | ${cell(r.rule)} | ${cell(r.name)} | ${cell(r.proof)} |`),
    '',
  ].join('\n');
}

function listFiles(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && /\.(md|txt)$/i.test(e.name)).map((e) => path.join(e.parentPath, e.name));
}

export function run(configFile, depsIn = {}) {
  const deps = {
    readFile: depsIn.readFile ?? ((f) => fs.readFileSync(f, 'utf8')),
    writeFile: depsIn.writeFile ?? ((f, t) => fs.writeFileSync(f, t)),
    remove: depsIn.remove ?? ((f) => fs.rmSync(f, { force: true })),
    listFiles: depsIn.listFiles ?? listFiles,
    mtime: depsIn.mtime ?? ((f) => fs.statSync(f).mtimeMs),
    exec: depsIn.exec ?? ((name, args) => spawnSync(name, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true })),
    now: depsIn.now ?? (() => new Date()),
    out: depsIn.out ?? ((l) => console.log(l)),
    home: depsIn.home,
  };
  const config = JSON.parse(deps.readFile(configFile));
  if (!Array.isArray(config.checks) || !config.checks.length) throw new Error('the config has no checks');
  const base = path.dirname(path.resolve(configFile));
  const outFile = config.out ? path.resolve(base, config.out) : null;
  const failures = outFile && `${outFile}.failures`;
  const stamp = deps.now().toISOString();
  let before = 0;
  if (failures) {
    try {
      before = Number(deps.readFile(failures)) || 0;
    } catch {
      /* no earlier failure */
    }
  }
  if (before >= 2) {
    const text = `# Rule check ${stamp}\n\nSTOPPED: two runs in a row failed. Nothing was checked. Remove ${path.basename(failures)} after looking.\n`;
    deps.writeFile(outFile, text);
    deps.out(text);
    return 2;
  }
  // Counted before the work: a run that is killed or crashes stays counted.
  if (failures) deps.writeFile(failures, String(before + 1));
  const rows = runChecks(config, deps, base);
  const text = table(rows, stamp);
  if (outFile) deps.writeFile(outFile, text);
  deps.out(text);
  if (failures) deps.remove(failures);
  if (rows.some((r) => r.state === BROKEN)) return 1;
  return rows.some((r) => r.state === UNREAD) ? 3 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf('--config');
  const file = at > 0 ? process.argv[at + 1] : null;
  if (!file) {
    console.error('node scripts/ops/rule-check.mjs --config <file.json>');
    process.exitCode = 2;
  } else {
    try {
      process.exitCode = run(file);
    } catch (e) {
      console.error(`rule-check failed: ${e.message}`);
      process.exitCode = 2;
    }
  }
}
