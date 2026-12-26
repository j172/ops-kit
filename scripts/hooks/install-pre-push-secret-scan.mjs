#!/usr/bin/env node
/**
 * Puts the pre-push secret scan into one repository:  node scripts/hooks/install-pre-push-secret-scan.mjs <path of the repository>
 * It copies the one scanner file into the repository's common hooks folder, so every worktree of it uses it. No git setting is changed.
 * Run it again to update the copy. It refuses to overwrite a pre-push hook it did not write, and a repository with core.hooksPath set.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MARK = "# secret-scan pre-push hook";
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = process.argv[2];

const fail = (message) => {
  console.error(message);
  process.exit(1);
};
if (!repo) fail("usage: install-pre-push-secret-scan.mjs <path of the repository>");
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
let hooksPath = "";
try {
  hooksPath = git("config", "--get", "core.hooksPath");
} catch {
  // exit code 1: the setting is not there, which is the normal case
}
if (hooksPath) fail(`core.hooksPath is set (${hooksPath}); this installer only writes the default hooks folder. Nothing written.`);

const hooks = path.join(common, "hooks");
const hook = path.join(hooks, "pre-push");
if (existsSync(hook) && !readFileSync(hook, "utf8").includes(MARK)) fail(`${hook} exists and was not written by this installer. Nothing written.`);

mkdirSync(hooks, { recursive: true });
copyFileSync(path.join(here, "pre-push-secret-scan.mjs"), path.join(hooks, "pre-push-secret-scan.mjs"));
writeFileSync(hook, `#!/bin/sh\n${MARK}\nexec node "$(dirname "$0")/pre-push-secret-scan.mjs" --hook "$@"\n`);
chmodSync(hook, 0o755);
console.log(`Installed: ${hook}`);
