import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, statSync, existsSync, readlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const script = path.resolve('scripts/deploy/migrate-to-releases.sh');
const bash = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('bash', args, { encoding: 'utf8', env: { ...process.env, ...env } });

test('migrate-to-releases.sh parses (bash -n)', () => {
  assert.equal(bash(['-n', script]).status, 0);
});

test('SITE is required', () => {
  assert.notEqual(bash([script, 'plan'], { SITE: '' }).status, 0);
});

test('unknown mode fails without touching anything', () => {
  const app = mkdtempSync(path.join(tmpdir(), 'mig-'));
  const r = bash([script, 'bogus'], { SITE: 'mall', APP_DIR: app });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /unknown mode/);
});

test('a legacy dir that already has an old releases/ folder (health apply-prebuilt) is still migratable', () => {
  const app = mkdtempSync(path.join(tmpdir(), 'mig-'));
  mkdirSync(path.join(app, 'releases/20261201T000000Z'), { recursive: true });
  const r = bash([script, 'plan'], { SITE: 'health', APP_DIR: app, APP_NAME: 'health-web', PORT: '3000', HEALTH_PATH: '/api/healthz', PM2_HOME: path.join(app, 'pm2home') });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('refuses an already-migrated dir (releases/legacy present) in every mutating mode', () => {
  const app = mkdtempSync(path.join(tmpdir(), 'mig-'));
  mkdirSync(path.join(app, 'releases/legacy'), { recursive: true });
  for (const mode of ['plan', 'backup', 'prepare', 'cutover']) {
    const r = bash([script, mode], { SITE: 'mall', APP_DIR: app });
    assert.notEqual(r.status, 0, mode);
    assert.match(r.stdout + r.stderr, /not a legacy app dir/, mode);
  }
});

test('rollback without an .old dir fails clearly', () => {
  const app = mkdtempSync(path.join(tmpdir(), 'mig-'));
  const r = bash([script, 'rollback'], { SITE: 'mall', APP_DIR: app });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /no .*\.old to roll back to/);
});

const hasRsync = bash(["-c", "command -v rsync"]).status === 0;
test("prepare: absent state files become empty FILES, absent dirs stay dirs, present files are copied", { skip: !hasRsync && "rsync not installed (runs on Linux CI/host)" }, () => {
  const base = mkdtempSync(path.join(tmpdir(), "mig-"));
  const app = path.join(base, "app");
  mkdirSync(app);
  writeFileSync(path.join(app, "present.json"), "{\"a\":1}");
  const r = bash([script, "prepare"], {
    SITE: "mall", APP_DIR: app,
    SHARED_LINKS: "absent.json:state/absent.json present.json:state/present.json logs:logs gone.sha256:state/gone.sha256",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const shared = path.join(app + ".rel", "shared");
  assert.ok(statSync(path.join(shared, "state/absent.json")).isFile(), "absent .json must be a file");
  assert.equal(statSync(path.join(shared, "state/absent.json")).size, 0);
  assert.ok(statSync(path.join(shared, "state/gone.sha256")).isFile(), "absent .sha256 must be a file");
  assert.ok(statSync(path.join(shared, "state/present.json")).isFile());
  assert.ok(statSync(path.join(shared, "logs")).isDirectory(), "absent non-state path stays a directory");
  assert.ok(existsSync(path.join(app + ".rel", "current")));
});

test('prepare: old releases/ is carried into releases/legacy and ROOT_LINKS makes relative root symlinks', { skip: !hasRsync && 'rsync not installed (runs on Linux CI/host)' }, () => {
  const base = mkdtempSync(path.join(tmpdir(), 'mig-'));
  const app = path.join(base, 'app');
  mkdirSync(path.join(app, 'releases/20261201T000000Z'), { recursive: true });
  writeFileSync(path.join(app, 'releases/20261201T000000Z/marker'), 'x');
  const r = bash([script, 'prepare'], { SITE: 'health', APP_DIR: app, APP_NAME: 'health-web', PORT: '3000', HEALTH_PATH: '/api/healthz', PM2_HOME: path.join(base, 'pm2home'), SHARED_LINKS: 'secrets.cfg:cfg logs:logs', ROOT_LINKS: 'secrets.cfg:shared/cfg logs:shared/logs' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(existsSync(path.join(app + '.rel', 'releases/legacy/releases/20261201T000000Z/marker')));
  assert.equal(readlinkSync(path.join(app + '.rel', 'secrets.cfg')), 'shared/cfg');
  assert.equal(readlinkSync(path.join(app + '.rel', 'logs')), 'shared/logs');
});

test('rehearse: the recorded pid is the node server (exec), the boot wait is ~90 s, and the stop is verified', () => {
  const src = readFileSync(script, 'utf8');
  assert.match(src, /exec env \$REHEARSE_OFF/, 'server must be exec-ed so $! is the node process');
  assert.match(src, /seq 1 45/, 'health wait must be about 90 s');
  assert.match(src, /stop_rehearsal\(\)/);
  assert.match(src, /\.lockhash/, 'prepare seeds .lockhash so release #1 skips npm install when the lockfile is unchanged');
  assert.match(src, /drop_view\(\)/, 'cleanup of a read-only view must not fail a passed rehearsal');
});
