// A shipped file in a shared directory is refreshed by a release unless it changed at run time.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sh = readFileSync(join(root, "scripts/deploy/remote-release.sh"), "utf8").replace(/\r\n/g, "\n");
const fn = sh.slice(sh.indexOf("sync_shipped() {"), sh.indexOf("\nswitch_to()"));

test("sync_shipped refreshes unchanged and missing files and keeps runtime-written ones", () => {
  const d = mkdtempSync(join(tmpdir(), "sync-"));
  const put = (p, v) => { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), v); };
  put("new/cards/base.png", "v2"); put("old/cards/base.png", "v1"); put("shared/cards/base.png", "v1");
  put("new/added.json", "a");
  put("new/cache.bin", "shipped2"); put("old/cache.bin", "shipped1"); put("shared/cache.bin", "written-at-run-time");
  put("shared/runtime-only.json", "r");
  const out = execFileSync("bash", ["-c", `set -euo pipefail; log() { echo "$*"; }\n${fn}\nsync_shipped new old shared`], { cwd: d, encoding: "utf8" });
  const read = (p) => readFileSync(join(d, p), "utf8");
  assert.equal(read("shared/cards/base.png"), "v2");
  assert.equal(read("shared/added.json"), "a");
  assert.equal(read("shared/cache.bin"), "written-at-run-time");
  assert.equal(read("shared/runtime-only.json"), "r");
  assert.ok(!existsSync(join(d, "shared/cards/base.png.shipped-tmp")));
  assert.match(out, /kept \(differs from the previous release\): cache\.bin/);
  assert.match(out, /2 refreshed, 1 kept/);
});
