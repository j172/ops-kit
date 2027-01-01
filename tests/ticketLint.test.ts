// ticket-lint and queue-ticket. Hermetic: a small stub parser module is written to a temp folder, so no private applier is needed.
// Set TICKET_PARSER_MODULE to a real applier to also run the parity test at the end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
// @ts-expect-error plain .mjs module, no type declarations
import { addToQueue, loadConfig, loadParser, lintTicket, resolveConfig } from '../scripts/lib/ticketLint.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'ticket-lint-'));
const repo = join(tmp, 'repo');
for (const d of ['src', 'tests', 'scripts']) mkdirSync(join(repo, d), { recursive: true });
writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1;\n');
writeFileSync(join(repo, 'tests/exists.test.ts'), '\n');

// Stub applier: same contract as the real one (parseTicket / matchesEntry), only as much logic as these tests need.
const STUB = join(tmp, 'stub-parser.cjs');
writeFileSync(
  STUB,
  `exports.parseTicket = function parseTicket(text) {
  const h = /^#{1,6}\\s*May change\\b[^\\n]*\\n((?:(?!#)[^\\n]*\\n?)+)/im.exec(text);
  const mayChange = h ? h[1].split(/\\r?\\n/).map((l) => l.trim()).filter((l) => l.startsWith('-')).map((l) => l.replace(/^-\\s*/, '').replace(/\\s*\\(.*$/, '').trim()).filter(Boolean) : [];
  const d = /^#{1,6}\\s*Done when[^\\n]*\\n([\\s\\S]*)$/im.exec(text);
  const doneWhen = d ? d[1] : '';
  const tests = [...doneWhen.matchAll(/tests\\/[\\w./-]+\\.test\\.\\w+/g)].map((m) => m[0]);
  return mayChange.length ? { ok: true, mayChange, doneWhen, tests } : { ok: false, reason: 'no May change entries' };
};
exports.matchesEntry = (t, e) => t === e || (e.endsWith('/') && t.startsWith(e));
`,
);
const STUB_ENV = { ...process.env, TICKET_PARSER_MODULE: pathToFileURL(STUB).href };

const MALL = {
  forbidden: ['(^|/)\\.env(\\.|$)', '(^|/)\\.github/workflows/', '(^|/)package\\.json$', '(^|/)\\.agents/hooks/', '(^|/)\\.git(/|$)'],
  fullSuite: { pattern: 'npm\\s+run\\s+test:unit\\b', command: 'npm run test:unit', ruling: 'full suite' },
  concretePathExecutors: ['gemini'],
};
const config = resolveConfig(MALL);
const parser = createRequire(import.meta.url)(STUB);

const CLI = join(import.meta.dirname, '..', 'scripts/ops/ticket-lint.mjs');
const QUEUE = join(import.meta.dirname, '..', 'scripts/ops/queue-ticket.mjs');
const CONFIG_FILE = join(tmp, 'ticket-lint.json');
writeFileSync(CONFIG_FILE, JSON.stringify(MALL));

function ticket(over: { executor?: string; turns?: string; may?: string[]; mayRaw?: string; done?: string; title?: string; status?: string } = {}) {
  const may = over.mayRaw ?? (over.may ?? ['src/a.ts', 'tests/new.test.ts']).map((e) => `- ${e}`).join('\n');
  return [
    `# T-01 | ${over.executor ?? 'Executor: grok-ok'} | lane A${over.title ?? ''}`,
    ...(over.status === undefined ? [] : [over.status]),
    over.turns ?? 'Max turns: 30',
    '## Why',
    'a reason',
    '## Do',
    'do the thing',
    '## May change',
    may,
    '## Done when (paste output)',
    over.done ?? 'node --test --import tsx tests/new.test.ts pass; npm run test:unit pass (full suite)',
  ].join('\n');
}
const lint = (text: string, cfg = config) => lintTicket(text, { parser, repoRoot: repo, config: cfg });
const has = (text: string, re: RegExp, cfg = config) => lint(text, cfg).problems.some((p: string) => re.test(p));

test('a clean ticket passes with no problems', () => {
  assert.deepEqual(lint(ticket()).problems, []);
});

test('a May change entry with a trailing parenthetical is flagged (the parser would silently strip it)', () => {
  assert.ok(has(ticket({ may: ['src/a.ts (the helper)', 'tests/new.test.ts'] }), /not a bare path/));
});

test('a prose line directly inside the May change section is flagged', () => {
  assert.ok(has(ticket({ mayRaw: '- src/a.ts\n- tests/new.test.ts\nOnly touch these two files.' }), /not a bare path/));
});

test('an empty May change list is a problem', () => {
  assert.ok(has(ticket({ mayRaw: '' }), /parseTicket/));
});

test('forbidden paths come from the config: workflows, package.json, hooks flagged; the generic defaults do not forbid them', () => {
  for (const p of ['.github/workflows/ci.yml', 'package.json', '.agents/hooks/guard.mjs']) {
    assert.ok(has(ticket({ may: [p, 'tests/new.test.ts'] }), /forbidden path/), p);
  }
  assert.ok(!has(ticket({ may: ['package.json', 'tests/new.test.ts'] }), /forbidden path/, resolveConfig()), 'defaults only forbid env, credentials and .git');
  assert.ok(has(ticket({ may: ['.env.local', 'tests/new.test.ts'] }), /forbidden path/, resolveConfig()));
});

test('more than maxEntries entries is a problem; the cap is configurable', () => {
  const may = ['src/a.ts', 'tests/new.test.ts', 'tests/b.test.ts', 'scripts/c.mjs', 'docs/d.md', 'data/e.json'];
  assert.ok(has(ticket({ may }), /max 5.*split/));
  assert.ok(!has(ticket({ may: may.slice(0, 5) }), /split/));
  assert.ok(!has(ticket({ may }), /split/, resolveConfig({ ...MALL, maxEntries: 6 })));
});

test('a Done-when that names only changed tests is flagged when fullSuite is configured; adding the full-suite command clears it; off when not configured', () => {
  const only = ticket({ done: 'node --test --import tsx tests/new.test.ts pass; npm run typecheck exit 0' });
  assert.ok(has(only, /full-suite command `npm run test:unit` \(full suite\)/));
  assert.ok(!has(ticket({ done: 'node --test --import tsx tests/new.test.ts pass; npm run test:unit pass' }), /full-suite/));
  assert.ok(!has(only, /full-suite/, resolveConfig()));
});

test('a concrete-path executor may not list a directory prefix; other executors may', () => {
  const dir = ['src/', 'tests/new.test.ts'];
  assert.ok(has(ticket({ executor: 'Executor: gemini-ok', may: dir }), /needs concrete file paths/));
  assert.ok(!has(ticket({ executor: 'Executor: grok-ok', may: dir }), /concrete/));
  assert.ok(!has(ticket({ executor: 'Executor: gemini-ok', may: ['src/a.ts', 'tests/new.test.ts'] }), /concrete/));
});

test('a test named in Done-when that is neither listed nor existing is flagged; an existing one is fine', () => {
  assert.ok(has(ticket({ done: 'node --test --import tsx tests/missing.test.ts pass; npm run test:unit' }), /missing\.test\.ts.*neither/));
  assert.ok(!has(ticket({ done: 'node --test --import tsx tests/exists.test.ts pass; npm run test:unit' }), /neither/));
});

test('missing Executor is flagged', () => {
  assert.ok(has(ticket({ executor: 'lane A' }), /Executor/));
});

test('Max turns above the cap, or missing, is flagged; the scope hint is only a warning', () => {
  assert.ok(has(ticket({ turns: 'Max turns: 60' }), /above the runner cap 40/));
  assert.ok(has(ticket({ turns: '' }), /missing `Max turns:`/));
  const r = lint(ticket({ turns: 'Max turns: 10' }));
  assert.deepEqual(r.problems, []);
  assert.match(r.warnings.join('\n'), /scope hint/);
});

test('a glob entry is a problem; a directory prefix ending in / is not', () => {
  assert.ok(has(ticket({ may: ['src/*.ts', 'tests/new.test.ts'] }), /glob entry/));
  assert.ok(!has(ticket({ may: ['src/', 'tests/new.test.ts'] }), /glob|bare|exist/));
});

test('a new path must sit under newFileRoots; a root-level new file is flagged', () => {
  assert.ok(has(ticket({ may: ['newroot.ts', 'tests/new.test.ts'] }), /does not exist and is not under/));
  assert.ok(has(ticket({ may: ['lib/x.ts', 'tests/new.test.ts'] }), /does not exist and is not under/));
  assert.ok(!has(ticket({ may: ['lib/x.ts', 'tests/new.test.ts'] }), /does not exist/, resolveConfig({ ...MALL, newFileRoots: ['lib', 'tests'] })));
});

test('missing Goal/Why and missing Done-when sections are flagged', () => {
  const bare = '# T | Executor: grok-ok\nMax turns: 20\n## May change\n- src/a.ts\n';
  const p = lint(bare).problems.join('\n');
  assert.match(p, /Goal \/ Do \/ Why/);
  assert.match(p, /Done-when/);
  assert.ok(!has(ticket().replace('## Why', '## Evidence').replace('## Do', '## Notes'), /Goal \/ Do/));
});

test('resolveConfig rejects a bad config with one line; loadConfig reads <repo>/.ticket-lint.json and falls back to defaults', () => {
  assert.throws(() => resolveConfig({ maxEntries: 0 }), /config\.maxEntries/);
  assert.throws(() => resolveConfig({ forbidden: ['('] }), /invalid regular expression/);
  assert.throws(() => resolveConfig({ fullSuite: { pattern: 'x' } }), /fullSuite/);
  assert.equal(loadConfig({ repoRoot: repo }).maxEntries, 5, 'no file: defaults');
  writeFileSync(join(repo, '.ticket-lint.json'), JSON.stringify({ maxEntries: 2 }));
  assert.equal(loadConfig({ repoRoot: repo }).maxEntries, 2);
  assert.equal(loadConfig({ file: CONFIG_FILE, repoRoot: repo }).maxEntries, 5, '--config wins over the repo file');
  writeFileSync(join(repo, '.ticket-lint.json'), '{}');
});

// ---- Status line, ruling number, binary files, exception line (ticket 04 / spec section 5) ----
const FULL = resolveConfig({
  ...MALL,
  requireStatus: true,
  rulingPattern: '\\bQ\\d{3,4}[a-z]?\\b',
  binaryExtensions: ['png', '.JPG', 'pdf'],
  exception: { pattern: '\\|\\s*Q2008 exception:\\s*(\\d+) files? accepted by Warroom (\\d{2}-\\d{2})\\b' },
});
const SIX = ['src/a.ts', 'tests/new.test.ts', 'tests/b.test.ts', 'scripts/c.mjs', 'docs/d.md', 'data/e.json'];
const EXC6 = ' | Q2008 exception: 6 files accepted by Warroom 12-17 (one coupled change)';

test('requireStatus: a ticket without a Status: line is flagged, with one it is not; off when not configured', () => {
  assert.ok(has(ticket({ title: ' (Q2027)' }), /missing a `Status:` line/, FULL));
  assert.ok(!has(ticket({ title: ' (Q2027)', status: 'Status: ready (Q2027)' }), /Status/, FULL));
  assert.ok(!has(ticket(), /Status/, config));
});

test('rulingPattern: a ticket citing no owner ruling number is flagged; any Qnnnn in the text clears it', () => {
  assert.ok(has(ticket({ status: 'Status: ready' }), /no owner ruling number cited/, FULL));
  assert.ok(!has(ticket({ status: 'Status: ready, per Q2027' }), /ruling number/, FULL));
  assert.ok(!has(ticket({ status: 'Status: ready, per Q2008b' }), /ruling number/, FULL));
  assert.ok(!has(ticket({ status: 'Status: ready' }), /ruling number/, config));
});

test('binaryExtensions: a concrete-path executor may not list a binary file (case and leading dot ignored); other executors may; text files are fine', () => {
  for (const f of ['public/a.png', 'public/b.JPG', 'docs/c.pdf']) {
    assert.ok(has(ticket({ executor: 'Executor: gemini-ok', may: [f, 'tests/new.test.ts'] }), /may not list a binary file/, FULL), f);
  }
  assert.ok(!has(ticket({ executor: 'Executor: grok-ok', may: ['public/a.png', 'tests/new.test.ts'] }), /binary/, FULL));
  assert.ok(!has(ticket({ executor: 'Executor: gemini-ok', may: ['src/a.ts', 'tests/new.test.ts'] }), /binary/, FULL));
});

test('exception line: waives ONLY the May-change cap, and only when the count in the header equals the real count', () => {
  const st = 'Status: ready, Q2008';
  assert.ok(!has(ticket({ may: SIX, title: EXC6, status: st }), /split the ticket/, FULL));
  assert.ok(has(ticket({ may: SIX, title: ' | Q2008 exception: 7 files accepted by Warroom 12-17', status: st }), /split the ticket/, FULL), 'wrong count');
  assert.ok(has(ticket({ may: SIX, status: st }), /split the ticket/, FULL), 'no exception line');
  assert.ok(has(ticket({ may: SIX, title: EXC6, status: st }), /split the ticket/, resolveConfig(MALL)), 'not configured: no waiver');
  // a line in the body is not a header: the exception must sit in the first lines of the ticket
  const body = `${ticket({ may: SIX, status: st })}\n${EXC6.replace('| ', '')}`;
  assert.ok(has(body, /split the ticket/, FULL));
  // every other problem stays under an exception: a forbidden path is still flagged
  assert.ok(has(ticket({ may: ['package.json', ...SIX.slice(1)], title: EXC6, status: st }), /forbidden path/, FULL));
  // an exception for a count under the cap changes nothing
  assert.ok(!has(ticket({ may: SIX.slice(0, 2), title: ' | Q2008 exception: 2 files accepted by Warroom 12-17', status: st }), /split/, FULL));
});

test('config rejects a bad exception, a non-boolean requireStatus and an invalid ruling pattern with one line', () => {
  assert.throws(() => resolveConfig({ exception: {} }), /config\.exception/);
  assert.throws(() => resolveConfig({ requireStatus: 'yes' }), /config\.requireStatus/);
  assert.throws(() => resolveConfig({ rulingPattern: '(' }), /invalid regular expression/);
});

// ---- per-repo sample tickets: mall, health and Index each carry their own config ----
const REPOS: Record<string, { cfg: ReturnType<typeof resolveConfig>; good: string; bad: string; badRe: RegExp }> = {
  mall: {
    cfg: FULL,
    good: ticket({ status: 'Status: ready, Q2027' }),
    bad: ticket({ status: 'Status: ready, Q2027', may: SIX }),
    badRe: /split the ticket/,
  },
  health: {
    cfg: resolveConfig({ maxEntries: 3, forbidden: ['(^|/)\\.env(\\.|$)', '(^|/)migrations/'], fullSuite: { pattern: 'npm\\s+test\\b', command: 'npm test' } }),
    good: ticket({ done: 'node --test --import tsx tests/new.test.ts pass; npm test pass (full suite)' }),
    bad: ticket({ done: 'node --test --import tsx tests/new.test.ts pass' }),
    badRe: /full-suite command `npm test`/,
  },
  index: {
    cfg: resolveConfig({ runnerTurnCap: 20, maxEntries: 4, concretePathExecutors: ['gemini', 'grok'], requireStatus: true }),
    good: ticket({ turns: 'Max turns: 20', status: 'Status: ready' }),
    bad: ticket({ turns: 'Max turns: 30', status: 'Status: ready' }),
    badRe: /above the runner cap 20/,
  },
};
for (const [name, r] of Object.entries(REPOS)) {
  test(`per-repo config: a ${name} sample ticket passes its own rules and the failing one is flagged by that repo's rule`, () => {
    assert.deepEqual(lint(r.good, r.cfg).problems, [], name);
    assert.ok(has(r.bad, r.badRe, r.cfg), name);
  });
}

test('the shipped example config resolves and its exception line works end to end', () => {
  const ex = resolveConfig(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'docs', 'ticket-lint.example.json'), 'utf8')));
  assert.equal(ex.maxEntries, 5);
  assert.ok(ex.exception && ex.binaryExtensions.includes('png') && ex.requireStatus);
  const t = ticket({ may: SIX, title: EXC6, status: 'Status: ready, Q2008' });
  assert.deepEqual(lint(t, ex).problems, []);
  assert.ok(has(ticket({ may: SIX, status: 'Status: ready, Q2008' }), /split the ticket/, ex));
});

// ---- queue helper ----
const writeTicket = (name: string, text: string) => { const p = join(repo, name); writeFileSync(p, text); return p; };
const runQueue = (args: string[]) => spawnSync(process.execPath, [QUEUE, '--repo', repo, '--config', CONFIG_FILE, ...args], { encoding: 'utf8', env: STUB_ENV });
const CRLF_QUEUE = '- [x] ticket=old.md | job=done1\r\n- [ ] ticket=b.md | job=open1\r\n- [ ] ticket=c.md | job=open2\r\n';

test('queue helper: a failing ticket leaves the queue file byte-identical and exits 1', () => {
  const q = join(repo, 'NEXT-A.txt');
  writeFileSync(q, CRLF_QUEUE);
  const bad = writeTicket('bad.md', ticket({ may: ['package.json', 'tests/new.test.ts'] }));
  const r = runQueue(['--queue', q, '--ticket', bad, '--job', 'j1']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /forbidden path/);
  assert.equal(readFileSync(q, 'utf8'), CRLF_QUEUE);
});

test('queue helper: a passing ticket appends exactly one CRLF line', () => {
  const q = join(repo, 'NEXT-B.txt');
  writeFileSync(q, CRLF_QUEUE);
  const good = writeTicket('good.md', ticket());
  const r = runQueue(['--queue', q, '--ticket', good, '--job', 'j2']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(q, 'utf8'), `${CRLF_QUEUE}- [ ] ticket=${good.replace(/\\/g, '/')} | job=j2\r\n`);
});

test('queue helper: --first inserts before the first open line', () => {
  const q = join(repo, 'NEXT-C.txt');
  writeFileSync(q, CRLF_QUEUE);
  const good = writeTicket('good2.md', ticket());
  assert.equal(runQueue(['--queue', q, '--ticket', good, '--job', 'jf', '--first']).status, 0);
  const lines = readFileSync(q, 'utf8').split('\r\n');
  assert.match(lines[0], /job=done1/);
  assert.match(lines[1], /^- \[ \] ticket=.*good2\.md \| job=jf$/);
  assert.match(lines[2], /job=open1/);
});

test('queue helper: a duplicate job id is refused and the queue is untouched; a prefix of another id is not a duplicate', () => {
  const q = join(repo, 'NEXT-D.txt');
  writeFileSync(q, CRLF_QUEUE);
  const good = writeTicket('good3.md', ticket());
  for (const job of ['open1', 'done1']) {
    const r = runQueue(['--queue', q, '--ticket', good, '--job', job]);
    assert.equal(r.status, 1, job);
    assert.match(r.stdout, /already in this queue/);
  }
  assert.equal(readFileSync(q, 'utf8'), CRLF_QUEUE);
  assert.notEqual(runQueue(['--queue', q, '--ticket', good, '--job', 'open']).status, 1);
});

test('addToQueue keeps LF queues LF and starts an empty queue with CRLF', () => {
  const lf = addToQueue('- [ ] ticket=a | job=x\n', { ticket: 't.md', job: 'y' });
  assert.ok(lf.ok && lf.text === '- [ ] ticket=a | job=x\n- [ ] ticket=t.md | job=y\n');
  const empty = addToQueue('', { ticket: 'C:\\x\\t.md', job: 'y' });
  assert.ok(empty.ok && empty.text === '- [ ] ticket=C:/x/t.md | job=y\r\n');
});

test('CLI: one `<file>: <problem>` line per problem, exit 1; clean exits 0; a bad config exits 2', () => {
  const run = (f: string, cfg = CONFIG_FILE) => spawnSync(process.execPath, [CLI, '--repo', repo, '--config', cfg, f], { encoding: 'utf8', env: STUB_ENV });
  const bad = writeTicket('cli-bad.md', ticket({ may: ['package.json', 'tests/new.test.ts'], turns: 'Max turns: 60' }));
  const r = run(bad);
  assert.equal(r.status, 1);
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.length >= 2 && lines.every((l: string) => l.startsWith(`${bad}: `)), r.stdout);
  assert.equal(run(writeTicket('cli-good.md', ticket())).status, 0);
  const brokenCfg = join(tmp, 'broken.json');
  writeFileSync(brokenCfg, '{ nope');
  const b = run(bad, brokenCfg);
  assert.equal(b.status, 2);
  assert.match(b.stderr, /cannot read config/);
});

test('CLI: a missing or unimportable parser module exits 3 with one line and never falls back to a copy', () => {
  const env = { ...process.env } as Record<string, string | undefined>;
  delete env.TICKET_PARSER_MODULE;
  for (const e of [env, { ...env, TICKET_PARSER_MODULE: pathToFileURL(join(tmp, 'nope.mjs')).href }]) {
    for (const [cli, args] of [[CLI, ['t.md']], [QUEUE, ['--queue', 'q.txt', '--ticket', 't.md', '--job', 'j']]] as const) {
      const r = spawnSync(process.execPath, [cli, '--repo', repo, ...args], { encoding: 'utf8', env: e as NodeJS.ProcessEnv });
      assert.equal(r.status, 3);
      assert.equal(r.stderr.trim(), 'applier parser not found');
    }
  }
});

// ---- optional parity with a real applier ----
const REAL = process.env.TICKET_PARSER_MODULE;
test('parity: the clean fixture also passes with the real applier parser', { skip: REAL ? false : 'TICKET_PARSER_MODULE not set' }, async () => {
  const real = await loadParser({ env: process.env });
  assert.ok(real.parser, 'real applier must load');
  assert.deepEqual(lintTicket(ticket(), { parser: real.parser, repoRoot: repo, config }).problems, []);
});

test('report tickets (Mode: report): patch-only checks are skipped; Mode / Web / Output / Max turns are required; grok-ok still needs Max turns (cap 40)', () => {
  const report = ['# R-01 | Executor: grok-ok | lane A', 'Mode: report', 'Web: off', 'Max turns: 30', 'Output: out/r.md', '', 'Summarise the thing.'].join('\n');
  assert.deepEqual(lint(report).problems, [], 'no Done-when / May change / Goal needed');
  assert.ok(has(report.replace('Web: off\n', ''), /without a `Web:` line/));
  assert.ok(has(report.replace('Output: out/r.md\n', ''), /without a `Report:` \/ `Output:` line/));
  assert.ok(has(report.replace('Max turns: 30\n', ''), /missing `Max turns:`/));
  assert.ok(has(report.replace('Max turns: 30', 'Max turns: 60'), /above the runner cap 40/));
  assert.ok(has(`${ticket()}\nOutput: out/r.md`, /without a `Mode:` line/), 'an Output: line on a non-report ticket needs Mode:');
  assert.ok(has(ticket({ turns: '' }), /missing `Max turns:`/), 'a patch ticket without Max turns is rejected');
  assert.ok(!has(ticket({ turns: 'Max turns: 40' }), /Max turns/));
});

// ---- Due / Stop when / Then (LOOP-01) ----
const DUE = 'Due: 2026-12-31 18:00 TW';
const STOP = 'Stop when: three failed attempts = stop and report';
const THEN = 'Then: pass -> SA2 merges; fail -> back to PG-B; late -> SA is told';
const withLines = (...lines: string[]) => `${ticket()}\n## Plan\n${lines.join('\n')}\n`;
const loopWarnings = (text: string) => lint(text).warnings.filter((w: string) => w.startsWith('loop: '));
const ERRORS = resolveConfig({ ...MALL, loopLines: 'error' });

test('all three lines present: no warning; a ticket without them is warned, not refused', () => {
  assert.deepEqual(loopWarnings(withLines(DUE, STOP, THEN)), []);
  const bare = lint(ticket());
  assert.deepEqual(bare.problems, []);
  assert.equal(loopWarnings(ticket()).length, 3);
});

test('Due: missing, without a time, without TW or not a real date is named', () => {
  for (const due of ['', 'Due: 2026-12-31', 'Due: 2026-12-31 18:00', 'Due: 2026-02-30 18:00 TW', 'Due: 2026-12-31 25:00 TW', 'Due: soon']) {
    assert.match(loopWarnings(withLines(due, STOP, THEN)).join('\n'), /Due:/, due);
  }
  assert.deepEqual(loopWarnings(withLines('- **Due:** 2026-12-31 18:00 TW', STOP, THEN)), []);
});

test('Stop when: missing or empty is named, with the default text', () => {
  for (const stop of ['', 'Stop when:']) assert.match(loopWarnings(withLines(DUE, stop, THEN)).join('\n'), /Stop when:.*three failed attempts/);
});

test('Then: each of pass, fail and late needs a step with a name; list lines count', () => {
  const miss = (then: string) => loopWarnings(withLines(DUE, STOP, then)).join('\n');
  assert.match(miss(''), /missing a `Then:`/);
  assert.match(miss('Then: pass -> SA2 merges; fail -> back to PG-B'), /no step for late/);
  assert.match(miss('Then: pass -> SA2 merges; late -> SA is told'), /no step for fail/);
  assert.match(miss('Then: pass -> merge it; fail -> back to PG-B; late -> SA is told'), /for pass names nobody/);
  assert.equal(miss('Then:\n- after pass: the owner is told\n- after a fail: back to the author\n- when late: Warroom is told'), '');
});

test('loopLines "error" refuses the ticket; report tickets carry the lines too; a bad value is refused', () => {
  assert.ok(has(ticket(), /missing a `Due:`/, ERRORS));
  assert.deepEqual(lint(withLines(DUE, STOP, THEN), ERRORS).problems, []);
  const report = ['# R-01 | Executor: grok-ok', 'Mode: report', 'Web: off', 'Max turns: 30', 'Output: out/r.md'].join('\n');
  assert.equal(loopWarnings(report).length, 3);
  assert.equal(lint(`${report}\n${DUE}\n${STOP}\n${THEN}`, ERRORS).problems.length, 0);
  assert.throws(() => resolveConfig({ loopLines: 'off' }), /config\.loopLines/);
});

test('a closed ticket ends as done with the full SHA, blocked with a name, or stopped at limit with what was tried', () => {
  const end = (status: string) => loopWarnings(withLines(`Status: ${status}`, DUE, STOP, THEN)).join('\n');
  const sha = 'a'.repeat(40);
  for (const status of ['open', 'open, part one done', `done ${sha}`, `done (${sha})`, 'blocked: no key yet, SA decides', 'stopped at limit (three tries with the parser)']) assert.equal(end(status), '', status);
  assert.match(end('done'), /without the full SHA/);
  assert.match(end('done abc1234'), /without the full SHA/);
  assert.match(end('blocked'), /who decides/);
  assert.match(end('blocked: no key yet'), /who decides/);
  assert.match(end('stopped at limit'), /what was tried/);
  for (const status of ['closed', 'merged', 'cancelled']) assert.match(end(status), /without an end state/, status);
  assert.deepEqual(lint(withLines('Status: done', DUE, STOP, THEN), ERRORS).problems, []);
});

// ---- release lines (a date is the latest time; no release time of its own; no look-first nobody asked for) ----
const release = (line: string, config?: unknown) => (config ? lint(withLines(line), config) : lint(withLines(line))).problems.filter((p: string) => p.startsWith('line '));

test('release (a): a go-live date without "latest" fails; with it, and other uses of "release", pass', () => {
  for (const bad of ['Aim: live 2027-01-04.', 'Part A: with the 01-04 home release if ready.', 'Target release: 01-03.', 'Sign-up opens soon (release 01-02 or 01-03).']) assert.match(release(bad).join('\n'), /without "latest"/, bad);
  for (const good of ['It goes live by 01-04.', 'Live by 2027-01-04.']) assert.deepEqual(release(good), [], good);
  for (const good of ['It must be live before sign-up opens 01-04.', 'Live before sign-up opens 01-04 (release 01-02 or 01-03).']) assert.deepEqual(release(good), [], good);
  for (const good of ['Latest: live 2027-01-04.', 'Live 01-04 at the latest.', 'Code after 01-02, NOT in the 12-31 release.', 'Base: branch x (in the 12-28 release).', 'Due: 2027-01-04 18:00 TW', 'List by 2027-01-05.', 'After the yes: next free release.']) assert.deepEqual(release(good), [], good);
});

test('release (b): a release time of its own fails; a hand-in time or an existing slot passes', () => {
  for (const bad of ['These buttons are due 12-31, in the 22:00 TW release.', 'Live 2027-01-02 with the 16:00 release.']) assert.match(release(bad).join('\n'), /release time of its own/, bad);
  for (const good of ['Release aim: tonight, before 01-02 09:31.', 'After the 01-01 11:00 release and the fix.', 'First release possible after the 20:00 one.', 'PR by 12-31 15:00.']) assert.deepEqual(release(good).filter((p: string) => /release time/.test(p)), [], good);
});

test('release (c): a look before release fails unless the line names the owner\'s ruling or needs the owner\'s tap', () => {
  for (const bad of ['Screenshots go to Warroom for the owner BEFORE the release.', 'Two screenshots to the owner first.']) assert.match(release(bad).join('\n'), /look before release/, bad);
  for (const good of ['Screenshots to the owner first (Q1000).', 'Screenshot to Warroom after release.', 'Screenshots of the death notice to the owner first.', 'No screenshots from streaming sites.', 'The owner signs in first.', 'Report screenshots to SA before release.']) assert.deepEqual(release(good), [], good);
});

test('release lines: a past fact is not refused', () => {
  for (const fact of ['It went live 01-01.', 'The fix was released live on 01-01.', 'Deploy log from 09:31.', 'The deploy itself succeeded (live 12:50).']) assert.deepEqual(release(fact), [], fact);
});

test('releaseLines "warn" is the rollback; report tickets are checked; a bad value is refused', () => {
  const warn = resolveConfig({ ...MALL, releaseLines: 'warn' });
  const bad = 'Aim: live 2027-01-04.';
  assert.deepEqual(release(bad, warn), []);
  assert.ok(lint(withLines(bad), warn).warnings.some((w: string) => w.startsWith('release: ')));
  const report = ['# R-01 | Executor: grok-ok', 'Mode: report', 'Web: off', 'Max turns: 30', 'Output: out/r.md', bad].join('\n');
  assert.match(lint(report).problems.join('\n'), /without "latest"/);
  assert.throws(() => resolveConfig({ releaseLines: 'off' }), /config\.releaseLines/);
});

test('queue helper: release lines stop a new ticket, and only warn on a ticket the queue already lists', () => {
  const file = writeTicket('release-line.md', withLines('Aim: live 2027-01-04.'));
  const queue = join(tmp, 'NEXT-release.txt');
  writeFileSync(queue, CRLF_QUEUE);
  const fresh = runQueue(['--queue', queue, '--ticket', file, '--job', 'new1']);
  assert.equal(fresh.status, 1);
  assert.match(fresh.stdout, /without "latest"/);
  writeFileSync(queue, `${CRLF_QUEUE}- [x] ticket=${file.replace(/\\/g, '/')} | job=part1\r\n`);
  const again = runQueue(['--queue', queue, '--ticket', file, '--job', 'part2']);
  assert.equal(again.status, 0, again.stdout);
  assert.match(again.stdout, /warning: release: /);
});

// ---- a far date needs its reason ----
const dated = (...lines: string[]) => ['# T-02 | Executor: grok-ok | lane A', 'From: planner, 2027-01-02.', ...ticket().split('\n').slice(1), ...lines].join('\n');
const farHits = (text: string) => lint(text).problems.filter((p: string) => /more than two days/.test(p));

test('far date: the reserve dates fail, the dates moved forward pass', () => {
  for (const old of ['Latest: text 01-08, screenshots 01-15.', 'Latest: ids 01-08, figures 01-10, cases 01-13.', 'Latest: 01-05.', 'Normal priority, aim 01-06.', 'Due: 2027-01-05 18:00 TW']) assert.equal(farHits(dated(old)).length, 1, old);
  for (const now of ['Latest: live 01-02 about 20:00.', 'Latest: figures live 01-03, county page 01-04.', 'Live by 01-04 at the latest.']) assert.deepEqual(farHits(dated(now)), [], now);
  assert.deepEqual(farHits(dated('Latest: text 01-05, screenshots 01-06.', 'Why not earlier: the test set comes from a second person, ready 01-04.')), []);
});

test('far date: quotes, tables, history and past facts do not count; no header date, no check; the year turns', () => {
  for (const line of ['| latest item | 2027-02-01 |', '> latest 01-20', 'The owner wrote "live 01-20".', 'History: latest 01-20 before the change.', '## History\nLatest 01-20.', 'It went live 01-20.', 'The show THE LIVE IN TOWN runs 01-08 to 01-24.', 'Latest read: newest 2026-12-31.']) assert.deepEqual(farHits(dated(line)), [], line);
  assert.deepEqual(farHits(withLines('Latest: 03-01.')), []);
  const yearEnd = (line: string) => dated(line).replace('2027-01-02', '2026-12-31');
  assert.deepEqual(farHits(yearEnd('Latest: 01-02.')), []);
  assert.equal(farHits(yearEnd('Latest: 01-05.')).length, 1);
});

test('far date: releaseLines "warn" turns it into a warning', () => {
  const warn = resolveConfig({ ...MALL, releaseLines: 'warn' });
  const r = lint(dated('Latest: 01-08.'), warn);
  assert.deepEqual(r.problems.filter((p: string) => /more than two days/.test(p)), []);
  assert.ok(r.warnings.some((w: string) => /^release: .*more than two days/.test(w)));
});
