import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, KEYS } from '../scripts/ops/settings.mjs';

const env = {
  SSH_HOST: 'host.example', SSH_USER: 'someone', SSH_KEY_PATH: '/k/key',
  MALL_PCDEPLOY_APP_DIR: '/srv/mall', HEALTH_PCDEPLOY_APP_DIR: '/srv/health', PCDEPLOY_PATH_PREFIX: '$HOME/.nvm/bin',
  MALL_PCDEPLOY_PATH_PREFIX: '$HOME/.nvm/bin',
};
const fake = (result = { status: 0, stdout: 'ok\n', stderr: '' }) => {
  const calls = [];
  const exec = (sshArgs, input) => {
    calls.push({ command: sshArgs.at(-1), input });
    return typeof result === 'function' ? result(sshArgs.at(-1)) : result;
  };
  return { calls, exec, env, readValue: () => '3' };
};
const refusedWith = (argv, code, deps = fake()) => {
  assert.throws(() => run(argv, deps), (e) => e.exit === code, argv.join(' '));
  assert.equal(deps.calls.length, 0, `${argv.join(' ')} reached the host`);
};

test('list runs the site script in the live release with the app node', () => {
  const d = fake();
  assert.deepEqual(run(['mall', 'list'], d), { exit: 0, out: ['ok'], err: [] });
  assert.equal(d.calls[0].command, 'cd /srv/mall/current && PATH="$HOME/.nvm/bin:$PATH" node scripts/settings-db.mjs list');
  assert.equal(d.calls[0].input, '');
});

test('the value of set travels on stdin only', () => {
  const d = fake();
  d.readValue = () => '"; rm -rf ~; "';
  run(['mall', 'set', 'posts.daily_max', '--q', 'Q1', '--by', 'PG-D', '--go'], d);
  assert.match(d.calls[0].command, /node scripts\/settings-db\.mjs set posts\.daily_max --q Q1 --by PG-D --go$/);
  assert.equal(d.calls[0].input, '"; rm -rf ~; "');
});

test('a name outside the agreed list never reaches the host', () => {
  for (const key of ['MYSQL_PASSWORD', 'posts.daily_max;id', 'line.token', '$(id)']) refusedWith(['mall', 'get', key], 2);
  refusedWith(['health', 'get', 'quiet.owner'], 2);
  refusedWith(['both', 'set', 'line.pause', '--q', 'Q1'], 2);
});

test('bad words are refused before any connection', () => {
  refusedWith(['mall', 'set', 'posts.daily_max', '--go'], 2);
  refusedWith(['mall', 'set', 'posts.daily_max', '--q', 'Q1;id', '--go'], 2);
  refusedWith(['mall', 'undo', 'posts.daily_max', '--q', 'Q1', '--by', 'a b'], 2);
  refusedWith(['mall', 'get', 'posts.daily_max', '--go'], 64);
  refusedWith(['mall', 'delete', 'posts.daily_max'], 64);
  refusedWith(['index', 'list'], 64);
  refusedWith(['mall', 'list'], 4, { ...fake(), env: { ...env, MALL_PCDEPLOY_APP_DIR: '/srv/x; id' } });
});

test('both: each site on its own line, the highest code wins, the second site runs after a failure', () => {
  const d = fake((command) => (command.includes('/srv/mall/') ? { status: 3, stdout: '', stderr: 'database unreadable: X\n' } : { status: 0, stdout: 'posts.daily_max = 3\n', stderr: '' }));
  assert.deepEqual(run(['both', 'get', 'posts.daily_max'], d), { exit: 3, out: ['health: posts.daily_max = 3'], err: ['mall: database unreadable: X'] });
  assert.equal(d.calls.length, 2);
});

test('both needs a directory for each site, checked before the first connection', () => {
  refusedWith(['both', 'get', 'posts.daily_max'], 4, { ...fake(), env: { ...env, HEALTH_PCDEPLOY_APP_DIR: '', PCDEPLOY_APP_DIR: '/srv/any' } });
});

test('an ssh failure is code 4 and repeats nothing ssh said', () => {
  const r = run(['mall', 'list'], fake({ status: 255, stdout: '', stderr: 'someone@host.example: Permission denied\n' }));
  assert.equal(r.exit, 4);
  assert.doesNotMatch(r.err.join(' '), /host\.example|someone/);
});

test('a host settings file is only named to node, per site; unset leaves the command as it was', () => {
  const d = fake();
  d.env = { ...env, HEALTH_SETTINGS_HOST_ENV_FILE: '$HOME/site/shared/env' };
  run(['both', 'get', 'posts.daily_max'], d);
  assert.doesNotMatch(d.calls[0].command, /--env-file/);
  assert.match(d.calls[1].command, /node --env-file="\$HOME\/site\/shared\/env" scripts\/settings-db\.mjs get posts\.daily_max$/);
  refusedWith(['health', 'list'], 4, { ...fake(), env: { ...env, HEALTH_SETTINGS_HOST_ENV_FILE: 'x"; id; "' } });
});

test('a relative key path is found under PCDEPLOY_KEY_ROOT; an absolute one is left alone', () => {
  const keyArg = (SSH_KEY_PATH) => {
    let args;
    run(['mall', 'list'], { env: { ...env, SSH_KEY_PATH, PCDEPLOY_KEY_ROOT: '/root/keys' }, exec: (a) => { args = a; return { status: 0 }; }, readValue: () => '' });
    return args[args.indexOf('-i') + 1];
  };
  assert.equal(keyArg('.ssh/id'), join('/root/keys', '.ssh/id').replace(/\\/g, '/'));
  assert.equal(keyArg('/k/key'), '/k/key');
});

test('the passphrase goes to the ssh process only; the helper holds no value and is removed', () => {
  const value = 'fake-phrase-for-test';
  let seen;
  const exec = (sshArgs, input, childEnv) => {
    const helper = childEnv.SSH_ASKPASS.replace(/^\/cygdrive\/([a-z])/, '$1:');
    seen = { sshArgs, input, childEnv, helper, text: readFileSync(helper, 'utf8') };
    return { status: 255, stdout: '', stderr: value };
  };
  const r = run(['mall', 'list'], { env: { ...env, SSH_KEY_PASSPHRASE: value }, exec, readValue: () => '' });
  assert.equal(seen.childEnv.SSH_PP, value);
  assert.equal(seen.childEnv.SSH_ASKPASS_REQUIRE, 'force');
  assert.doesNotMatch([...seen.sshArgs, seen.input, seen.text, ...r.out, ...r.err].join(' '), /fake-phrase/);
  assert.ok(!seen.sshArgs.includes('BatchMode=yes'));
  assert.equal(existsSync(seen.helper), false);
});

test('a write records who made it: --go without --by never reaches the host', () => {
  refusedWith(['mall', 'set', 'posts.daily_max', '--q', 'Q1', '--go'], 2);
  refusedWith(['mall', 'undo', 'posts.daily_max', '--q', 'Q1', '--go'], 2);
});

test('a lost connection during a write does not claim that nothing was written', () => {
  const lost = { status: null, stdout: '', stderr: '' };
  const write = run(['mall', 'undo', 'posts.daily_max', '--q', 'Q1', '--by', 'PG-D', '--go'], fake(lost));
  assert.equal(write.exit, 4);
  assert.match(write.err[0], /may or may not be written; run get/);
  assert.match(run(['mall', 'get', 'posts.daily_max'], fake(lost)).err[0], /not reachable/);
});

test('health can be read but not written, alone or inside both', () => {
  for (const target of ['health', 'both']) {
    refusedWith([target, 'set', 'posts.daily_max'], 2);
    refusedWith([target, 'set', 'posts.daily_max', '--q', 'Q1', '--by', 'PG-D', '--go'], 2);
    refusedWith([target, 'undo', 'posts.daily_max'], 2);
  }
  assert.equal(run(['health', 'get', 'posts.daily_max'], fake()).exit, 0);
});

test('no key name looks like a secret', () => {
  for (const key of Object.values(KEYS).flat()) assert.doesNotMatch(key, /token|secret|pass|key|mysql/i);
});
