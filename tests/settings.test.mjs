import test from 'node:test';
import assert from 'node:assert/strict';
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

test('no key name looks like a secret', () => {
  for (const key of Object.values(KEYS).flat()) assert.doesNotMatch(key, /token|secret|pass|key|mysql/i);
});
