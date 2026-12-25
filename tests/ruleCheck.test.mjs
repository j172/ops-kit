// rule-check with fake files and commands: invented names, decisions and dates only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { run, runChecks, localDate, KEPT, BROKEN, UNREAD } from '../scripts/ops/rule-check.mjs';

const BASE = path.join(os.tmpdir(), 'invented-rules');
const at = (name) => path.join(BASE, name);
const NOW = new Date('2031-05-10T01:00:00Z'); // 09:00 on 05-10 at +8

function world({ files = {}, commands = () => ({ status: 1, stdout: '' }) } = {}) {
  const fs = Object.fromEntries(Object.entries(files).map(([k, v]) => [at(k), v]));
  const ran = [];
  const said = [];
  return {
    fs,
    ran,
    said,
    deps: {
      readFile: (f) => {
        if (!(f in fs)) throw new Error('missing');
        return fs[f];
      },
      writeFile: (f, t) => {
        fs[f] = t;
      },
      remove: (f) => delete fs[f],
      listFiles: (dir) => {
        const found = Object.keys(fs).filter((f) => f.startsWith(dir + path.sep));
        if (!found.length) throw new Error('missing');
        return found;
      },
      exec: (name, args) => {
        ran.push([name, ...args]);
        return commands(name, args);
      },
      now: () => NOW,
      out: (l) => said.push(l),
      home: BASE,
    },
  };
}
const one = (w, check) => runChecks({ utcOffsetHours: 8, checks: [check] }, w.deps, BASE)[0];
const ok = (value) => () => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) });

test('dates are local at the configured offset', () => {
  assert.equal(localDate(Date.parse('2031-05-09T16:30:00Z'), 8), '2031-05-10');
});

test('releases: full slots are kept; unused slots are broken only while work waits', () => {
  const log = ['2031-05-08T17:00:00.000Z [site-a] release ok', '2031-05-09T02:00:00.000Z [site-a] release ok', '2031-05-09T03:00:00.000Z [site-b] release ok', '2031-05-09T04:00:00.000Z [site-a] FAILED: x'].join('\n');
  const check = { type: 'releases', rule: 'D1', log: 'deploy.log', app: 'site-a', slots: 2, repo: 'invented/site-a' };
  assert.equal(one(world({ files: { 'deploy.log': log } }), check).state, KEPT);
  const waiting = one(world({ files: { 'deploy.log': log }, commands: ok([{ number: 7, isDraft: false }, { number: 8, isDraft: true }]) }), { ...check, slots: 4 });
  assert.equal(waiting.state, BROKEN);
  assert.match(waiting.proof, /2 of 4 .* 1 pull request\(s\) and 0 dated draft\(s\) wait: #7$/);
  const drafts = [{ number: 9, isDraft: true, title: 'x (release 05-20)' }, { number: 10, isDraft: true, title: 'y (A2, 05-21) later' }, { number: 11, isDraft: true, title: 'z (05-22)' }, { number: 12, isDraft: true, title: 'no date' }];
  const held = one(world({ files: { 'deploy.log': log }, commands: ok(drafts) }), { ...check, slots: 4 });
  assert.equal(held.state, BROKEN);
  assert.match(held.proof, /0 pull request\(s\) and 2 dated draft\(s\) wait: #9; #11$/);
  assert.equal(one(world({ files: { 'deploy.log': log }, commands: ok([]) }), { ...check, slots: 4 }).state, KEPT);
  assert.equal(one(world({ files: { 'deploy.log': log } }), { ...check, slots: 4 }).state, UNREAD);
  assert.equal(one(world(), check).state, UNREAD);
});

test('plan rows: later than tomorrow needs a reason', () => {
  const plan = '## A\n| Release | What |\n|---|---|\n| 05-11 09:00 | tomorrow |\n| 05-13 | late, no reason |\n\n| Item | Date | Reason |\n|---|---|---|\n| thing | 05-20 | waits for a part |\n| other | 05-21 |  |\n';
  const row = one(world({ files: { 'plan.md': plan } }), { type: 'plan-rows', file: 'plan.md' });
  assert.equal(row.state, BROKEN);
  assert.match(row.proof, /^2: 2031-05-13 05-13; 2031-05-21 other$/);
  assert.equal(one(world({ files: { 'plan.md': 'no table' } }), { type: 'plan-rows', file: 'plan.md' }).state, UNREAD);
});

test('plan rows: only the first table of the newest section is read', () => {
  const plan = [
    '## Plan as of 05-09 10:00', '| Release | Reason for the date |', '|---|---|', '| 05-20 |  |',
    '## Plan as of 05-10 06:00 (lead)', '', '| Release | Reason for the date |', '|---|---|', '| 05-15 | waits for a part |', '| 05-16 |  |', '',
    '| Release | What |', '|---|---|', '| 05-30 | history |',
  ].join('\n');
  const check = { type: 'plan-rows', file: 'plan.md', section: 'Plan as of' };
  assert.equal(one(world({ files: { 'plan.md': plan } }), check).proof, '1: 2031-05-16 05-16');
  assert.equal(one(world({ files: { 'plan.md': plan } }), { ...check, section: 'Nothing' }).state, UNREAD);
});

test('outbound name: robots rules are not ours', () => {
  const grep = 'origin/main:robots.ts:1:  { userAgent: "SomeBot", allow: "/" },';
  assert.equal(one(world({ commands: ok(grep) }), { type: 'outbound-name', repos: ['repo-a'], allowed: 'good-bot/1.0' }).state, KEPT);
});

test('tsv: rows must match, required names must be there, a missing file or column is not kept', () => {
  const check = { type: 'tsv', file: 'posts-{date}.tsv', column: 'tapped', match: '^yes$' };
  const file = 'id\ttapped\np1\tyes\np2\tno\n';
  assert.deepEqual(one(world({ files: { 'posts-2031-05-10.tsv': file } }), check).proof, '1: p2');
  assert.equal(one(world({ files: { 'posts-2031-05-10.tsv': 'id\ttapped\np1\tyes\n' } }), check).state, KEPT);
  assert.match(one(world({ files: { 'posts-2031-05-10.tsv': 'id\ttapped\n' } }), { ...check, required: ['list-a'] }).proof, /list-a is not listed/);
  assert.equal(one(world({ files: { 'posts-2031-05-10.tsv': 'id\tx\n' } }), check).state, UNREAD);
  assert.equal(one(world(), check).state, UNREAD);
});

test('outbound name: another literal or a browser name is broken, the allowed one and exceptions are not', () => {
  const grep = [
    "origin/main:a.mjs:1:  headers: { 'user-agent': 'good-bot/1.0' },",
    "origin/main:b.mjs:2:  'User-Agent': 'Mozilla/5.0 (Invented)',",
    "origin/main:c.py:3:  ua = {'User-Agent': 'other-bot'}",
    'origin/main:d.mjs:4:  const ua = req.headers["user-agent"];',
    "origin/main:e.mjs:5:  'user-agent': `good-bot/${v}`,",
    "origin/main:ok/f.mjs:6:  'User-Agent': 'Mozilla/5.0',",
  ].join('\n');
  const check = { type: 'outbound-name', repos: ['repo-a'], allowed: 'good-bot/1.0', exceptions: ['^repo-a/ok/'] };
  const row = one(world({ commands: ok(grep) }), check);
  assert.match(row.proof, /^2: repo-a\/b\.mjs:2; repo-a\/c\.py:3$/);
  assert.equal(one(world({ commands: () => ({ status: 1, stdout: '' }) }), check).state, KEPT);
  assert.equal(one(world({ commands: () => ({ status: 128, stdout: '' }) }), check).state, UNREAD);
});

test('workflow and scheduled task: old, failed or unreadable is never kept', () => {
  const flow = { type: 'gh-runs', repo: 'invented/a', workflow: 'w.yml', maxAgeHours: 24 };
  const runs = (createdAt, conclusion) => one(world({ commands: ok([{ createdAt, conclusion }]) }), flow).state;
  assert.equal(runs('2031-05-09T20:00:00Z', 'success'), KEPT);
  assert.equal(runs('2031-05-09T20:00:00Z', 'failure'), BROKEN);
  assert.equal(runs('2031-05-01T20:00:00Z', 'success'), BROKEN);
  assert.equal(one(world(), flow).state, UNREAD);
  const after = (list) => one(world({ commands: ok(list) }), flow).state;
  const skipped = { createdAt: '2031-05-09T23:00:00Z', conclusion: 'skipped' };
  assert.equal(after([skipped, { createdAt: '2031-05-09T20:00:00Z', conclusion: 'success' }]), KEPT);
  assert.equal(after([skipped]), BROKEN);
  const task = { type: 'windows-task', task: 'invented-task', maxAgeHours: 24 };
  assert.equal(one(world({ commands: ok({ last: '2031-05-09T20:00:00Z', result: 0 }) }), task).state, KEPT);
  assert.equal(one(world({ commands: ok({ last: '2031-05-09T20:00:00Z', result: 1 }) }), task).state, BROKEN);
  assert.equal(one(world({ commands: ok('not json') }), task).state, UNREAD);
  const odd = world();
  assert.equal(one(odd, { ...task, task: "a'; rm x" }).state, UNREAD);
  assert.equal(odd.ran.length, 0);
});

test('decisions: an old one needs a ticket or a commit; young, listed and other speakers are left out', () => {
  const ledger = [
    '- 2031-05-01 10:00 TW | Owner | **Q1** with a ticket',
    '- 2031-05-01 10:00 TW | Owner | **Q2** in a commit',
    '- 2031-05-01 10:00 TW | Owner | **Q3** forgotten',
    '- 2031-05-01 10:00 TW | Owner | **Q4** needs none',
    '- 2031-05-09 10:00 TW | Owner | **Q5** young',
    '- 2031-05-01 10:00 TW | Lead | **Q6** not the owner',
    '- 2031-04-01 10:00 TW | Owner | **Q7** before the start date',
  ].join('\n');
  const check = { type: 'decisions', ledger: 'ledger.md', since: '2031-05-01', ticketDirs: ['tickets'], repos: ['repo-a'], noTicketNeeded: ['Q4'] };
  const w = world({ files: { 'ledger.md': ledger, 'tickets/a.md': 'does Q1' }, commands: ok('feat: thing (Q2)\n') });
  assert.equal(one(w, check).proof, '1: Q3');
  assert.equal(one(world({ files: { 'ledger.md': ledger } }), check).state, UNREAD);
  const shapes = [
    '- **Q8** (owner 2031-05-01 ~10:00 TW, window): forgotten',
    '- 2031-05-01 10:0x TW | Owner (typed elsewhere) | Q10 without bold',
    '- 2031-05-01 (no time) (owner) Q9 in a third shape',
  ].join('\n');
  const both = one(world({ files: { 'ledger.md': shapes, 'tickets/a.md': '' } }), { ...check, repos: [] });
  assert.equal(both.proof, '2: Q8; Q10 (1 owner lines in another shape were not checked)');
  assert.equal(one(world({ files: { 'ledger.md': 'nothing here', 'tickets/a.md': '' } }), check).state, UNREAD);
});

test('tsv: an old file is broken when a greatest age is set', () => {
  const check = { type: 'tsv', file: 'a.tsv', column: 's', match: 'ok', maxAgeHours: 24 };
  const aged = (hours) => {
    const w = world({ files: { 'a.tsv': 'id\ts\nx\tok\n' } });
    w.deps.mtime = () => NOW.getTime() - hours * 3600000;
    return one(w, check).state;
  };
  assert.equal(aged(1), KEPT);
  assert.equal(aged(30), BROKEN);
  assert.equal(one(world(), check).state, UNREAD);
});

test('run: writes the table, exit code by the worst row, stops after two failed runs', () => {
  const config = { utcOffsetHours: 8, out: 'latest.md', checks: [{ type: 'tsv', rule: 'D9', file: 'none.tsv', column: 'a', match: 'x' }] };
  const w = world({ files: { 'config.json': JSON.stringify(config) } });
  assert.equal(run(at('config.json'), w.deps), 3);
  assert.match(w.fs[at('latest.md')], /\| CANNOT READ \| D9 \| tsv \| cannot read none\.tsv \|/);
  assert.ok(!(at('latest.md.failures') in w.fs));
  w.fs[at('latest.md.failures')] = '2';
  assert.equal(run(at('config.json'), w.deps), 2);
  assert.match(w.fs[at('latest.md')], /STOPPED/);
  assert.throws(() => run(at('missing.json'), w.deps));
});
