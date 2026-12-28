// The command on invented repositories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const script = path.resolve(import.meta.dirname, '../scripts/checks/old-tests.mjs');
const OLD = 'one\ntwo\nthree\nfour\n';
const permission = (files, more = {}) => ({ repo: 'toy', writer: 'lane-1', by: 'lead', until: '2030-01-02', files, ...more });
const row = (maxChanged, p = 'tests/a.test.mjs') => ({ path: p, maxChanged });

/** main holds two files; `work` changes the branch; `onMain` moves main afterwards. */
function run(work, { permissions = [], onMain, merge = false, args = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'old-tests-'));
  const repo = path.join(root, 'repo');
  const allow = path.join(root, 'allow');
  fs.mkdirSync(repo);
  fs.mkdirSync(allow);
  permissions.forEach((p, i) => fs.writeFileSync(path.join(allow, `p${i}.json`), typeof p === 'string' ? p : JSON.stringify(p)));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: repo, stdio: 'ignore' });
  const write = (files) => {
    for (const [f, body] of Object.entries(files)) {
      const p = path.join(repo, f);
      if (body === null) fs.rmSync(p);
      else {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body);
      }
    }
    git('add', '-A');
    git('commit', '-qm', 'c', '--allow-empty');
  };
  try {
    git('init', '-q', '-b', 'main');
    write({ 'tests/a.test.mjs': OLD, 'src/code.js': 'x\n' });
    git('checkout', '-q', '-b', 'work');
    write(work);
    if (onMain) {
      git('checkout', '-q', 'main');
      write(onMain);
      git('checkout', '-q', 'work');
      if (merge) git('merge', '-q', '--no-edit', 'main');
    }
    const r = spawnSync(process.execPath, [script, '--repo', repo, '--repo-name', 'toy', '--writer', 'lane-1', '--allow', allow, '--main', 'main', '--today', '2030-01-01', ...args], { encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const changed = { 'tests/a.test.mjs': 'one\nTWO\nthree\nfour\n' };

test('new tests and other files need no permission', () => {
  assert.equal(run({ 'tests/new.test.mjs': 'n\n', 'src/code.js': 'y\n' }).code, 0);
});

test('a changed old test stops without permission and passes with one', () => {
  const stopped = run(changed);
  assert.equal(stopped.code, 1);
  assert.match(stopped.out, /tests\/a\.test\.mjs: 1 line\(s\); no permission names this file/);
  assert.equal(run(changed, { permissions: [permission([row(1)])] }).code, 0);
});

test('renamed, deleted and weakened by .skip all stop', () => {
  assert.match(run({ 'tests/a.test.mjs': null, 'tests/b.test.mjs': OLD }).out, /a\.test\.mjs: deleted or renamed, 4/);
  assert.equal(run({ 'tests/a.test.mjs': null }).code, 1);
  assert.equal(run({ 'tests/a.test.mjs': `test.skip\n${OLD}` }).code, 1);
});

test('expired, wrong writer, wrong repository, no approver, too many lines', () => {
  const why = (p) => run(changed, { permissions: [p] });
  assert.match(why(permission([row(1)], { until: '2029-12-31' })).out, /expired/);
  assert.equal(why(permission([row(1)], { until: '2030-01-01' })).code, 0, 'the last day still counts');
  assert.match(why(permission([row(1)], { writer: 'lane-2' })).out, /is for writer lane-2/);
  assert.match(why(permission([row(1)], { repo: 'other' })).out, /no permission/);
  assert.equal(why(permission([row(1)], { by: '' })).code, 1);
  assert.equal(why(permission([row(1)], { until: 'soon' })).code, 1);
  const two = { 'tests/a.test.mjs': 'ONE\ntwo\nTHREE\nfour\n' };
  assert.match(run(two, { permissions: [permission([row(1)])] }).out, /2 changed lines, p0\.json allows 1/);
  assert.equal(run(two, { permissions: [permission([row(1)]), permission([row(1)])] }).code, 1, 'permissions do not add up');
});

test('what the main branch brought is no change: merged in, or made the same way', () => {
  assert.equal(run({ 'src/code.js': 'y\n' }, { onMain: changed, merge: true }).code, 0);
  assert.equal(run(changed, { onMain: changed }).code, 0);
  assert.equal(run(changed, { onMain: { 'tests/a.test.mjs': 'one\nTWO\nthree\nfour\nfive\n' } }).code, 0);
  const own = run({ 'tests/a.test.mjs': 'one\nTWO\nthree\nFOUR\n' }, { onMain: changed });
  assert.match(own.out, /1 line\(s\)/);
  assert.equal(own.code, 1);
});

test('what cannot be checked is exit 2, never a pass', () => {
  assert.equal(run(changed, { permissions: ['{oops'] }).code, 2);
  assert.equal(run(changed, { args: ['--main', 'no-such-ref'] }).code, 2);
  assert.equal(run(changed, { args: ['--allow', 'no-such-folder'] }).code, 2);
  assert.equal(run(changed, { args: ['--wrtier', 'x'] }).code, 2);
});
