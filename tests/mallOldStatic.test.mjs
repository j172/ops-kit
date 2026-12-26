// mall's old style and script files count their 3 days from the release that last used them, not from the day they were built.
// Drill in temporary folders: a release that was live for 10 days, then two switches.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildRemoteEnv } from "../scripts/lib/pcDeploy.mjs";

const rd = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const fn = /^carry_old_static\(\) \{[\s\S]*?^\}$/m.exec(rd("scripts/deploy/remote-release.sh"))?.[0];
const app = JSON.parse(rd("scripts/deploy/apps/mall.json"));
const bash = spawnSync("bash", ["-c", "true"]).error ? "no bash on this machine" : false;

const put = (root, file, daysOld = 0) => {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, file);
  const when = new Date(Date.now() - daysOld * 86_400_000);
  utimesSync(path, when, when);
};
const chunk = (rel, name) => `${rel}/.next/static/chunks/${name}`;
const release = (root, prev, rel, now) => {
  const env = { ...process.env, DIST_DIR: app.dist_dir, NOW: String(now) };
  const r = spawnSync("bash", ["-c", `set -euo pipefail\nlog() { echo "$*"; }\n${fn}\ncarry_old_static ${prev} ${rel}`], { cwd: root, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test("mall's settings name the build folder, and it reaches the host", () => {
  assert.equal(app.dist_dir, ".next");
  assert.match(buildRemoteEnv({ SITE: "mall", DIST_DIR: app.dist_dir }, "a"), /DIST_DIR='\.next'/);
});

test("files of a release that was live 10 days are still there after the switch", { skip: bash }, () => {
  const root = mkdtempSync(join(tmpdir(), "mall-static-"));
  put(root, chunk("a", "a.css"), 10);
  put(root, chunk("b", "b.css"));
  const now = Math.floor(Date.now() / 1000);
  release(root, "a", "b", now);
  assert.ok(existsSync(join(root, chunk("b", "a.css"))));
});

test("they stay for 3 days after that switch and are left out later", { skip: bash }, () => {
  const root = mkdtempSync(join(tmpdir(), "mall-static-"));
  put(root, chunk("a", "a.css"), 10);
  put(root, chunk("b", "b.css"), 10);
  put(root, chunk("c", "c.css"));
  put(root, chunk("d", "d.css"));
  const now = Math.floor(Date.now() / 1000);
  release(root, "a", "b", now);
  release(root, "b", "c", now + 2 * 86_400);
  assert.ok(existsSync(join(root, chunk("c", "a.css"))), "2 days after it was replaced");
  release(root, "c", "d", now + 4 * 86_400);
  assert.equal(existsSync(join(root, chunk("d", "a.css"))), false, "4 days after it was replaced");
  assert.ok(existsSync(join(root, chunk("d", "b.css"))), "b was replaced 2 days before");
});
