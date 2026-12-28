// The previous release's browser files stay servable: build folder from the site's config, age from the day a file was replaced.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildRemoteEnv } from "../scripts/lib/pcDeploy.mjs";

const rd = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const script = rd("scripts/deploy/remote-release.sh");
const fn = /^carry_old_static\(\) \{[\s\S]*?^\}$/m.exec(script)?.[0];
const bash = spawnSync("bash", ["-c", "true"]).error ? "no bash on this machine" : false;

const put = (root, file, text, daysOld = 0) => {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const when = new Date(Date.now() - daysOld * 86_400_000);
  utimesSync(path, when, when);
};
const run = (root, { prev = "a", rel = "b", now, dist = ".next3" } = {}) => {
  const env = { ...process.env, DIST_DIR: dist, ...(now ? { NOW: String(now) } : {}) };
  const r = spawnSync("bash", ["-c", `set -euo pipefail\nlog() { echo "$*"; }\n${fn}\nmkdir -p ${rel}\ncarry_old_static ${prev} ${rel}\necho end`], { cwd: root, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const root = () => mkdtempSync(join(tmpdir(), "old-static-"));
const chunk = (rel, name) => `${rel}/.next3/static/chunks/${name}`;

test("the folder reaches the host from health's app settings; the release step calls the function", () => {
  assert.equal(JSON.parse(rd("scripts/deploy/apps/health.json")).dist_dir, ".next3");
  assert.match(rd("scripts/deploy/pc-deploy.mjs"), /cfg\.DIST_DIR = appCfg\.dist_dir/);
  assert.match(buildRemoteEnv({ SITE: "health", DIST_DIR: ".next3", HEALTH_PATH: "/h" }, "a"), /DIST_DIR='\.next3'/);
  assert.match(script, /carry_old_static "releases\/\$prev" "\$rel"/);
});

test("own files of the new release stay; the closing line counts what was carried", { skip: bash }, () => {
  const r = root();
  put(r, chunk("a", "old.js"), "old");
  put(r, chunk("a", "same.js"), "previous");
  put(r, chunk("b", "same.js"), "new", 6);
  assert.match(run(r), /\.next3\/static, 1 carried, 0 too old, 0 failed/);
  assert.equal(readFileSync(join(r, chunk("b", "old.js")), "utf8"), "old");
  assert.equal(readFileSync(join(r, chunk("b", "same.js")), "utf8"), "new");
});

test("a 10 day old release is carried once, and gone 4 days later", { skip: bash }, () => {
  const r = root();
  put(r, chunk("a", "a.js"), "a", 10);
  put(r, chunk("b", "b.js"), "b");
  const now = Math.floor(Date.now() / 1000);
  run(r, { now });
  assert.ok(existsSync(join(r, chunk("b", "a.js"))));
  assert.match(run(r, { prev: "b", rel: "c", now: now + 4 * 86400 }), /1 carried, 1 too old/);
  assert.equal(existsSync(join(r, chunk("c", "a.js"))), false);
  assert.ok(existsSync(join(r, chunk("c", "b.js"))));
});

test("no DIST_DIR: said in the log, .next/static as before; no previous folder: nothing fails", { skip: bash }, () => {
  const r = root();
  assert.match(run(r, { dist: "" }), /DIST_DIR not set, \.next\/static as before[\s\S]*end/);
  put(r, "a/.next/static/x.js", "x");
  put(r, "a/.next/static/stale.js", "s", 6);
  run(r, { dist: "" });
  assert.ok(existsSync(join(r, "b/.next/static/x.js")));
  assert.equal(existsSync(join(r, "b/.next/static/stale.js")), false);
});

test("a damaged line in the previous list is skipped; a failing step cannot end the release", { skip: bash }, () => {
  const r = root();
  put(r, chunk("a", "old.js"), "old");
  put(r, "a/.inherited-static", "garbage ./chunks/old.js\n\n12x ./chunks/old.js\n");
  assert.match(run(r), /1 carried, 0 too old/);
  assert.match(script, /\( carry_old_static "releases\/\$prev" "\$rel" \) \|\| log "old static files: failed, release goes on"/);
});

test("the file list needs no /dev/fd; a list that cannot be read is a failure, not an empty success", { skip: bash }, () => {
  assert.doesNotMatch(fn, /<\(|>\(/);
  const r = root();
  put(r, chunk("a", "old.js"), "old");
  const env = { ...process.env, DIST_DIR: ".next3" };
  const res = spawnSync("bash", ["-c", `set -euo pipefail\nlog() { echo "$*"; }\nfind() { return 1; }\n${fn}\nmkdir -p b\ncarry_old_static a b || echo caught`], { cwd: r, encoding: "utf8", env });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /could not be read in full\ncaught/);
});
