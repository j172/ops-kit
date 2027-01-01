// ticket-lint: lint an agent-lane ticket BEFORE it is queued, so a bad ticket never costs a lane run.
// App-neutral: every repo-specific rule (caps, forbidden paths, new-file roots, full-suite gate, concrete-path executors)
// comes from a per-repo JSON config (see docs/TICKET-LINT.md). No host names, user paths or secrets live in this file.
// The May-change parser is NOT copied: it is imported from the applier module (env TICKET_PARSER_MODULE, or `parserModule`
// in the config). There is no fallback copy: when the applier cannot be imported the tools exit 3.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Generic defaults. A repo config overrides any key; arrays replace, they are not merged. */
export const DEFAULT_CONFIG = Object.freeze({
  parserModule: null,
  runnerTurnCap: 40,
  maxEntries: 5,
  turnsPerEntry: 8,
  newFileRoots: ['tests', 'scripts', 'src', 'docs', 'public', 'data'],
  forbidden: ['(^|/)\\.env(\\.|$)', 'credential|secret|\\.pem$|\\.key$|service-account|id_rsa', '(^|/)\\.git(/|$)'],
  fullSuite: null,
  concretePathExecutors: [],
  binaryExtensions: [],
  requireStatus: false,
  rulingPattern: null,
  exception: null,
  ticketDirs: ['.scratch/*/issues'],
  closedStatusPattern: '\\b(?:closed|done|merged|cancell?ed)\\b',
  overlapExempt: [],
  // Due / Stop when / Then: 'warn' while new, 'error' once they are a rule; back to 'warn' is the rollback
  loopLines: 'warn',
  // release lines (dates, release times, a look before release): 'error' is the rule; 'warn' is the rollback
  releaseLines: 'error',
  // who a `Then:` step may name
  namePattern:'\\b(?:[A-Z]{2,}[\\w-]*|Warroom|owner|author|executor)\\b',
});

const BARE = /^[\w@./[\]*-]+$/;

/** Merge a repo config over the defaults and compile its regexes. Throws a one-line Error on a bad config. */
export function resolveConfig(raw = {}) {
  const c = { ...DEFAULT_CONFIG, ...raw };
  for (const k of ['runnerTurnCap', 'maxEntries', 'turnsPerEntry']) {
    if (!Number.isInteger(c[k]) || c[k] < 1) throw new Error(`config.${k} must be a positive integer`);
  }
  for (const k of ['newFileRoots', 'forbidden', 'concretePathExecutors', 'binaryExtensions', 'ticketDirs', 'overlapExempt']) {
    if (!Array.isArray(c[k]) || c[k].some((x) => typeof x !== 'string')) throw new Error(`config.${k} must be an array of strings`);
  }
  const rx = (src, flags) => {
    try { return new RegExp(src, flags); } catch { throw new Error(`config has an invalid regular expression: ${src}`); }
  };
  let fullSuite = null;
  if (c.fullSuite) {
    if (typeof c.fullSuite.pattern !== 'string' || typeof c.fullSuite.command !== 'string') throw new Error('config.fullSuite needs string `pattern` and `command`');
    fullSuite = { re: rx(c.fullSuite.pattern, 'i'), command: c.fullSuite.command, ruling: c.fullSuite.ruling ? String(c.fullSuite.ruling) : '' };
  }
  if (typeof c.requireStatus !== 'boolean') throw new Error('config.requireStatus must be true or false');
  if (!['warn', 'error'].includes(c.loopLines)) throw new Error('config.loopLines must be "warn" or "error"');
  if (!['warn', 'error'].includes(c.releaseLines)) throw new Error('config.releaseLines must be "warn" or "error"');
  if (typeof c.namePattern !== 'string') throw new Error('config.namePattern must be a string');
  let exception = null;
  if (c.exception) {
    if (typeof c.exception.pattern !== 'string') throw new Error('config.exception needs a string `pattern` with the file count as its first capture group');
    exception = { re: rx(c.exception.pattern, 'i') };
  }
  return {
    parserModule: c.parserModule ? String(c.parserModule) : null,
    runnerTurnCap: c.runnerTurnCap,
    maxEntries: c.maxEntries,
    turnsPerEntry: c.turnsPerEntry,
    newFileRoots: [...c.newFileRoots],
    forbidden: c.forbidden.map((s) => rx(s, 'i')),
    fullSuite,
    concretePathExecutors: c.concretePathExecutors.map((s) => rx(s, 'i')),
    binaryExtensions: c.binaryExtensions.map((e) => e.replace(/^\./, '').toLowerCase()),
    requireStatus: c.requireStatus,
    rulingRe: c.rulingPattern ? rx(c.rulingPattern, '') : null,
    exception,
    ticketDirs: [...c.ticketDirs],
    closedRe: rx(String(c.closedStatusPattern), 'i'),
    overlapExempt: [...c.overlapExempt],
    loopLines: c.loopLines,
    releaseLines: c.releaseLines,
    nameRe: rx(c.namePattern, ''),
  };
}

/** Load a config file (or `<repoRoot>/.ticket-lint.json` when no path is given and it exists; else defaults). */
export function loadConfig({ file, repoRoot = process.cwd() } = {}) {
  const target = file || path.join(repoRoot, '.ticket-lint.json');
  if (!file && !existsSync(target)) return resolveConfig();
  let raw;
  try { raw = JSON.parse(readFileSync(target, 'utf8')); } catch (e) { throw new Error(`cannot read config ${target}: ${e instanceof Error ? e.message : String(e)}`); }
  return resolveConfig(raw);
}

/** Import parseTicket and matchesEntry from the applier module. Returns { parser } or { error } (never a fallback copy). */
export async function loadParser({ env = process.env, config } = {}) {
  const spec = env.TICKET_PARSER_MODULE || config?.parserModule;
  if (!spec) return { error: 'applier parser not found' };
  try {
    const mod = await import(spec);
    if (typeof mod.parseTicket !== 'function' || typeof mod.matchesEntry !== 'function') return { error: 'applier parser not found' };
    return { parser: { parseTicket: mod.parseTicket, matchesEntry: mod.matchesEntry }, spec };
  } catch {
    return { error: 'applier parser not found' };
  }
}

/**
 * Raw lines of the May-change section as the applier sees them (same locating regexes), so prose that parseTicket silently
 * strips (parentheticals, trailing notes) can still be flagged. Returns an array of raw item strings.
 */
export function rawMayChangeItems(text) {
  const mc = /^\s*(?:[-*]\s*)?May change:[ \t]*(\S.*)$/im.exec(text);
  if (mc) {
    const ticks = [...mc[1].matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
    return ticks.length ? ticks : mc[1].split(',').map((x) => x.trim()).filter(Boolean);
  }
  const h = /^#{1,6}\s*May change\b[^\n]*\n((?:(?!#)[^\n]*\n?)+)/im.exec(text);
  if (!h) return [];
  return h[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => l.replace(/^[-*]\s*/, '').replace(/\*\*/g, '').trim());
}

const isBareItem = (item) => item.split(',').every((p) => BARE.test(p.trim().replace(/^`|`$/g, '')));

/**
 * A Warroom-approved exception line in the ticket header waives ONLY the May-change cap. It must match config.exception.pattern,
 * and its first capture group (the file count) must equal the real number of May-change entries and be above the cap.
 */
export function exceptionCovers(text, count, config) {
  if (!config.exception) return false;
  const header = text.split(/\r?\n/).slice(0, 3).join('\n'); // the title header only, never the body
  const m = config.exception.re.exec(header);
  return !!m && Number(m[1]) === count && count > config.maxEntries;
}

export const STOP_WHEN_DEFAULT = 'the same failure twice = change the method; three failed attempts = stop and report what was tried, what blocks, who decides';

/** The text after `<label>:` (plain, bold or a list item) and the offset where it starts, or null. */
function labelled(text, label) {
  const m = new RegExp(`^[ \\t]*(?:[-*][ \\t]*)?(?:\\*\\*)?${label}(?:\\*\\*)?:(?:\\*\\*)?[ \\t]*(.*)$`, 'im').exec(text);
  return m ? { value: m[1].trim(), end: m.index + m[0].length } : null;
}

const realDate = (y, mo, d, h, mi) => {
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && h < 24 && mi < 60;
};

/** The three lines that keep a ticket from running in circles. Returns one message per thing that is missing. */
export function loopProblems(text, config = resolveConfig()) {
  const out = [];
  const due = labelled(text, 'Due');
  const at = due && /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})[ \t]*TW\b/.exec(due.value);
  if (!due) out.push('missing a `Due:` line (date and time, TW: `Due: 2026-12-31 18:00 TW`)');
  else if (!at || !realDate(...at.slice(1).map(Number))) out.push(`\`Due:\` needs a real date and time with TW (\`2026-12-31 18:00 TW\`): ${due.value}`);

  const stop = labelled(text, 'Stop when');
  if (!stop?.value) out.push(`missing a \`Stop when:\` line (default text: "${STOP_WHEN_DEFAULT}")`);

  const then = labelled(text, 'Then');
  if (!then) out.push('missing a `Then:` line (the next step after pass, after fail and when late, each with a name)');
  else {
    // the line itself and the list or indented lines right under it
    const lines = [then.value];
    for (const l of text.slice(then.end).split(/\r?\n/).slice(1)) {
      if (!/^(?:[ \t]*[-*]|[ \t]+\S)/.test(l)) break;
      lines.push(l);
    }
    const steps = lines.join('\n').split(/[;\n]/);
    for (const [key, re] of [['pass', /\bpass(?:ed|es)?\b/i], ['fail', /\bfail(?:ed|s|ure)?\b/i], ['late', /\blate\b/i]]) {
      const step = steps.find((s) => re.test(s));
      if (!step) out.push(`\`Then:\` has no step for ${key}`);
      else if (!config.nameRe.test(step.replace(re, ''))) out.push(`\`Then:\` step for ${key} names nobody (who merges, who gets it back, who is told)`);
    }
  }
  return out;
}

const DATE = String.raw`(?:20\d\d-)?(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d-])`;
const CLOCK = String.raw`(?<![\d:])(?:[01]\d|2[0-3]):[0-5]\d`;
// a go-live date planned for this work
const GO_LIVE = [
  String.raw`\b(?:aim|target(?: release)?|planned|release aim|release date|go[- ]live|goes live|live|release)\b\s*:?\s*(?:(?:live|on|before)\s+)?${DATE}`, // "live by <date>" is a latest date and does not match
  String.raw`\b(?:with|in) the ${DATE}[^.;()]{0,30}?\brelease\b`,
];
// a release time of its own
const RELEASE_TIME = [String.raw`\b(?:release|live|deploy)\b[^.;]{0,30}?${CLOCK}`, String.raw`${CLOCK}(?: TW)?[^.;]{0,12}?\brelease\b`];
const OTHER_SLOT = new RegExp(String.raw`\b(?:after|not|since|from)\s+(?:the\s+)?(?:${DATE}\s+)?$`, 'i'); // a release that already has its slot
const DEADLINE = new RegExp(String.raw`\b(?:before|by|until)\s+(?:${DATE}\s+)?$`, 'i'); // "before 01-02 09:31" is a hand-in time
const PAST_FACT = /\b(?:went|was|were|been|got|already|released|deployed|shipped|succeeded|failed)\s*\(?\s*$/i; // "went live 01-01" has happened
// "before sign-up opens 01-04": an event with its date is the latest time
const BEFORE_EVENT = new RegExp(String.raw`\bbefore\s+(?!(?:the|a|an)\s+${DATE})(?:(?!(?:release|live|deploy)\b)[A-Za-z][\w'-]*\s+){1,5}${DATE}`, 'i');
// someone's look before the release, as a condition
const LOOK_FIRST = /(?:\b(?:screenshots?|samples?|pictures?)\b[^.]{0,200}?(?:\bbefore (?:the |any )?(?:release|going live|it goes live)\b|\b(?:to|for) (?:the )?owner\b[^.;]{0,20}\bfirst\b))|\bowner\b[^.;]{0,30}\b(?:sees?|looks?|checks?)\b[^.;]{0,20}\bfirst\b|\b(?:live|release)\b[^.;]{0,20}\bonly after the owner'?s? (?:yes|look|ok)\b/i;
const OWNER_TAP = /\b(?:owner'?s tap|deaths?|arrests?|illness|apolog(?:y|ies)|safety|privacy|money)\b/i;

/** Is there a match of one of `sources` that does not refer to another release (or, for a time, to a deadline)? */
function plans(line, sources, { deadlines = false } = {}) {
  return sources.some((src) => [...line.matchAll(new RegExp(src, 'gi'))].some((m) => {
    const before = line.slice(0, m.index);
    if (OTHER_SLOT.test(before) || PAST_FACT.test(before) || /\b(?:after|not|never|log|succeeded|failed)\b/i.test(m[0])) return false;
    if (!deadlines) return true;
    const time = new RegExp(CLOCK).exec(m[0]);
    return !time || !DEADLINE.test(line.slice(0, m.index + time.index));
  }));
}

/** Release lines that hold finished work back. One message per line and rule; `Due:`, `Source:` and `Base:` lines are facts. */
export function releaseProblems(text, config = resolveConfig()) {
  const ruling = config.rulingRe ?? /\bQ\d{3,4}[a-z]?\b/;
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const at = `line ${i + 1}`;
    if (!/^\s*(?:[-*]\s*)?(?:Due|Source|Base)\s*:/i.test(line)) {
      if (!/\blatest\b/i.test(line) && !BEFORE_EVENT.test(line) && plans(line, GO_LIVE)) out.push(`${at}: a go-live date without "latest" (a date is only the latest time)`);
      if (plans(line, RELEASE_TIME, { deadlines: true })) out.push(`${at}: a release time of its own (finished work joins the next release)`);
    }
    if (LOOK_FIRST.test(line) && /\b(?:owner|Warroom)\b/i.test(line) && !ruling.test(line) && !OWNER_TAP.test(line)) {
      out.push(`${at}: a look before release as a condition (name the Q number where the owner asked for it)`);
    }
  });
  return out;
}

const DAY_MS = 86_400_000;
const FUTURE_LINE = /\b(?:[Ll]ive|[Dd]ue|[Ll]atest|[Aa]im)\b/; // lines with a live, due or latest date; "LIVE" in capitals is a show title

/** A `YYYY-MM-DD` or `MM-DD` match as a UTC time; a bare month-day takes the year that puts it nearest the ticket's own date. */
function dayOf(text, own) {
  const [y, m, d] = text.length > 5 ? text.split('-').map(Number) : [new Date(own).getUTCFullYear(), ...text.split('-').map(Number)];
  const at = Date.UTC(y, m - 1, d);
  if (text.length > 5 || Math.abs(at - own) <= 183 * DAY_MS) return at;
  return Date.UTC(at < own ? y + 1 : y - 1, m - 1, d);
}

/**
 * A live, due or latest date more than two days after the ticket's own date needs a `Why not earlier:` line.
 * The own date is the first full date in the first three lines; without one nothing can be measured.
 * Table rows, quotes, `History:` / `Source:` / `Base:` lines and sections headed "History" do not count.
 */
export function farDateProblems(text) {
  const lines = text.split(/\r?\n/);
  const header = /\b20\d\d-\d\d-\d\d\b/.exec(lines.slice(0, 3).join('\n'));
  if (!header || /\bwhy not earlier\s*:/i.test(text)) return [];
  const own = dayOf(header[0], 0);
  const out = [];
  let history = false;
  lines.forEach((raw, i) => {
    if (/^#{1,6}\s/.test(raw)) history = /history/i.test(raw);
    if (history || /^\s*[|>]/.test(raw) || /^\s*(?:[-*]\s*)?(?:History|Source|Base)\s*:/i.test(raw)) return;
    const line = raw.replace(/「[^」]*」|"[^"]*"|“[^”]*”|(?<![A-Za-z])'[^']*'(?![A-Za-z])/g, ' ');
    if (!FUTURE_LINE.test(line)) return;
    const far = [...line.matchAll(new RegExp(String.raw`(?<![\d-])${DATE}`, 'g'))].find((m) => !PAST_FACT.test(line.slice(0, m.index).replace(/\b(?:live|on)\s+(?:on\s+)?$/i, '')) && dayOf(m[0], own) - own > 2 * DAY_MS);
    if (far) out.push(`line ${i + 1}: ${far[0]} is more than two days after the ticket's date (${header[0]}) without a "Why not earlier:" line`);
  });
  return out;
}

/**
 * The end state of a closed ticket: `done` with the full SHA, `blocked` with what is missing and who decides, or
 * `stopped at limit` with what was tried. The last two never count as passed. Open tickets give null.
 */
export function endStateProblem(text, config = resolveConfig()) {
  const value = labelled(text, 'Status')?.value ?? '';
  const state = /^(done|blocked|stopped at limit)\b(.*)$/i.exec(value);
  if (!state) {
    const closed = config.closedRe.exec(value);
    return closed?.index === 0 ? `closed ticket without an end state: \`Status: done\` (full SHA), \`blocked\` or \`stopped at limit\`` : null;
  }
  const word = state[1].toLowerCase();
  const rest = state[2].replace(/^[\s:;,(\-]+|[\s)]+$/g, '');
  if (word === 'done') return /\b[0-9a-f]{40}\b/i.test(rest) ? null : '`Status: done` without the full SHA';
  if (word === 'blocked') return rest && config.nameRe.test(rest) ? null : '`Status: blocked` must say what is missing and who decides';
  return rest ? null : '`Status: stopped at limit` must say what was tried';
}

/**
 * Lint one ticket text. `parser` = { parseTicket, matchesEntry } from the applier; `config` = resolveConfig() output.
 * Returns { problems: string[], warnings: string[] }. Problems make the ticket ineligible for the queue; warnings are advice only.
 */
export function lintTicket(text, { parser, repoRoot = process.cwd(), config = resolveConfig() } = {}) {
  const problems = [];
  const warnings = [];
  for (const p of loopProblems(text, config)) {
    if (config.loopLines === 'error') problems.push(p);
    else warnings.push(`loop: ${p}`);
  }
  const end = endStateProblem(text, config);
  if (end) warnings.push(`loop: ${end}`); // always a warning
  for (const p of [...releaseProblems(text, config), ...farDateProblems(text)]) {
    if (config.releaseLines === 'error') problems.push(p);
    else warnings.push(`release: ${p}`);
  }
  // report tickets (Mode: report) change no files: skip the patch-only checks (Executor parse, Goal, Done-when, May change, paths) and require Mode / Web / Max turns / Output instead
  const rmode = /^\s*(?:[-*]\s*)?Mode:\s*(\S+)/im.exec(text);
  const hasOutputLine = /^\s*(?:[-*]\s*)?(?:Report|Output)(?:\s+(?:to|path|file))?:\s*\S/im.test(text);
  if (rmode && /^report/i.test(rmode[1])) {
    if (!/^\s*(?:[-*]\s*)?Web:\s*\S/im.test(text)) problems.push('report ticket (Mode: report) without a `Web:` line');
    if (!hasOutputLine) problems.push('report ticket (Mode: report) without a `Report:` / `Output:` line');
    const rmt = /Max turns:\s*(\d+)/i.exec(text);
    if (!rmt) problems.push('missing `Max turns:` line');
    else if (Number(rmt[1]) > config.runnerTurnCap) problems.push(`Max turns ${rmt[1]} is above the runner cap ${config.runnerTurnCap}`);
    return { problems: [...new Set(problems)], warnings };
  }
  if (hasOutputLine && !rmode) problems.push('report ticket without a `Mode:` line');
  const parsed = parser.parseTicket(text);
  if (!parsed.ok) problems.push(`parseTicket: ${parsed.reason}`);

  // required sections
  const executor = /(?:^|[\s|])Executor:\s*(\S+)/im.exec(text);
  if (!executor) problems.push('missing `Executor:`');
  if (!/^\s*(?:#{1,6}\s*)?(?:[-*]\s*)?(?:Goal|Do|Why|Scope|Evidence|Task)\b/im.test(text)) problems.push('missing a Goal / Do / Why / Scope / Evidence / Task heading or line');
  if (!/^\s*(?:#{1,6}\s*)?(?:[-*]\s*)?(?:Done when|Acceptance|Tests)\b/im.test(text)) problems.push('missing Done-when / Acceptance / Tests');
  if (!/May change/i.test(text)) problems.push('missing `## May change` (or `May change:`)');
  if (config.requireStatus && !/^\s*(?:[-*]\s*)?Status:\s*\S/im.test(text)) problems.push('missing a `Status:` line');
  if (config.rulingRe && !config.rulingRe.test(text)) problems.push('no owner ruling number cited (the ticket must name the ruling it implements)');

  // prose directly inside the May-change section (parseTicket strips parentheticals and notes without complaint)
  for (const item of rawMayChangeItems(text)) {
    if (!isBareItem(item)) problems.push(`May change entry is not a bare path (prose, parenthesis or note): ${item}`);
  }

  // Max turns (required for every executor, grok-ok included; the runner's default is 8 turns and the run dies with exit 90)
  const mt = /Max turns:\s*(\d+)/i.exec(text);
  if (!mt) problems.push('missing `Max turns:` line');
  else if (Number(mt[1]) > config.runnerTurnCap) problems.push(`Max turns ${mt[1]} is above the runner cap ${config.runnerTurnCap}`);

  const concrete = !!executor && config.concretePathExecutors.some((re) => re.test(executor[1]));

  if (parsed.ok) {
    const entries = parsed.mayChange;
    if (entries.length > config.maxEntries) {
      if (!exceptionCovers(text, entries.length, config)) problems.push(`${entries.length} May change entries (max ${config.maxEntries}): split the ticket`);
    }
    if (mt && entries.length * config.turnsPerEntry > Number(mt[1])) warnings.push(`scope hint: ${entries.length} entries x ${config.turnsPerEntry} = ${entries.length * config.turnsPerEntry} turns > Max turns ${mt[1]}`);
    for (const e of entries) {
      if (e.includes('*') && !e.endsWith('/')) problems.push(`glob entry is not allowed (only a directory prefix ending in /): ${e}`);
      if (!BARE.test(e)) { problems.push(`May change entry is not a bare path: ${e}`); continue; }
      if (e.startsWith('/') || /^[A-Za-z]:/.test(e) || e.split('/').includes('..')) { problems.push(`unsafe path in May change: ${e}`); continue; }
      if (config.forbidden.some((re) => re.test(e))) { problems.push(`forbidden path in May change: ${e}`); continue; }
      if (concrete && e.endsWith('/')) { problems.push(`executor ${executor[1]} needs concrete file paths, not a directory prefix: ${e}`); continue; }
      if (concrete && config.binaryExtensions.includes((/\.([A-Za-z0-9]+)$/.exec(e)?.[1] ?? '').toLowerCase())) { problems.push(`executor ${executor[1]} may not list a binary file: ${e}`); continue; }
      if (!e.includes('*') && !existsSync(path.join(repoRoot, e))) {
        const root = e.split('/')[0];
        if (!e.includes('/') || !config.newFileRoots.includes(root)) problems.push(`path does not exist and is not under ${config.newFileRoots.map((r) => `${r}/`).join(' ')}: ${e}`);
      }
    }
    // full-suite gate: a gate that runs only the changed tests is not a gate
    if (config.fullSuite && !config.fullSuite.re.test(parsed.doneWhen || text)) {
      const r = config.fullSuite.ruling ? ` (${config.fullSuite.ruling})` : '';
      problems.push(`Done-when must include the full-suite command \`${config.fullSuite.command}\`${r}: changed tests alone are not a gate`);
    }
    // a test named in Done-when/Tests must be listed or already exist
    for (const t of parsed.tests) {
      const listed = entries.some((e) => parser.matchesEntry(t, e));
      if (!listed && !existsSync(path.join(repoRoot, t))) problems.push(`Done-when names ${t}, which is neither in the May change list nor an existing file (the gate would run a missing test)`);
    }
  }
  return { problems: [...new Set(problems)], warnings };
}

/** Read and lint a ticket file. Returns output lines `<file>: <problem>` (problems) and `<file>: warning: ...` (warnings). */
export function lintFile(file, opts) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return { problems: [`${file}: cannot read ticket`], warnings: [] }; }
  const r = lintTicket(text, opts);
  return { problems: r.problems.map((p) => `${file}: ${p}`), warnings: r.warnings.map((w) => `${file}: warning: ${w}`) };
}

/**
 * Add `- [ ] ticket=<path> | job=<id>` to queue text. Keeps the file's own line ending (CRLF for an empty file).
 * Refuses a job id already present on any line. `first` inserts before the first open `- [ ]` line.
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
export function addToQueue(queueText, { ticket, job, first = false }) {
  const eol = queueText.includes('\r\n') ? '\r\n' : queueText.includes('\n') ? '\n' : '\r\n';
  const escaped = job.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\bjob=${escaped}(?![\\w.-])`).test(queueText)) return { ok: false, reason: `job id ${job} is already in this queue` };
  const line = `- [ ] ticket=${ticket.replace(/\\/g, '/')} | job=${job}`;
  const lines = queueText.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  let at = lines.length;
  if (first) {
    const i = lines.findIndex((l) => /^\s*-\s*\[ \]/.test(l));
    if (i >= 0) at = i;
  }
  lines.splice(at, 0, line);
  return { ok: true, text: lines.join(eol) + eol };
}
