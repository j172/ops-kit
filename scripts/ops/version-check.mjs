#!/usr/bin/env node
// OPSKIT-VERSION-CHECK-01 (Q2198b): compares the shared package versions across the app repos, from git, read-only.
//   node scripts/ops/version-check.mjs --repo mall=<path> --repo health=<path> --repo index=<path> [--ref origin/main] [--config versions.json] [--warn] [--json]
// For each repo it reads `git show <ref>:package.json` and `git show <ref>:package-lock.json` (never the working tree, never the network) and checks every package in
// versions.json: the declared version must be the EXACT expected pin (no ^ or ~), the locked version must equal it, and the same package must not differ between repos.
// Exit 0 = no drift, 1 = drift (or --warn: always 0, prints the same table so a deploy can show it as a warning), 2 = usage/read error.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const RANGE = /^[\^~<>=*]|\|\||\sx\s|^latest$/;

/** Pure. repos: { name: { pkg, lock } } (parsed JSON or null). expected: { name: "x.y.z" }. Returns { rows, drift }. */
export const compareVersions = (repos, expected) => {
  const rows = [];
  for (const [pkgName, want] of Object.entries(expected)) {
    const row = { pkg: pkgName, want, repos: {}, problems: [] };
    const seen = new Set();
    for (const [repo, data] of Object.entries(repos)) {
      const all = { ...(data.pkg?.dependencies ?? {}), ...(data.pkg?.devDependencies ?? {}) };
      const declared = all[pkgName] ?? null;
      const locked = data.lock?.packages?.[`node_modules/${pkgName}`]?.version ?? null;
      row.repos[repo] = { declared, locked };
      if (declared === null) continue; // package not used by this repo
      seen.add(locked ?? declared);
      if (RANGE.test(declared)) row.problems.push(`${repo}: declared as a range (${declared}); pin it exactly`);
      else if (declared !== want) row.problems.push(`${repo}: declared ${declared}, expected ${want}`);
      if (locked !== null && locked !== want) row.problems.push(`${repo}: locked ${locked}, expected ${want}`);
      if (locked === null && data.lock) row.problems.push(`${repo}: not in the lockfile`);
    }
    if (seen.size > 1) row.problems.push(`versions differ between repos: ${[...seen].join(", ")}`);
    rows.push(row);
  }
  return { rows, drift: rows.some((r) => r.problems.length > 0) };
};

/** Pure: the @types/node major must follow the host runtime major (22). */
export const nodeTypesMajorProblem = (repos, hostMajor = 22) => {
  const out = [];
  for (const [repo, data] of Object.entries(repos)) {
    const v = data.pkg?.devDependencies?.["@types/node"] ?? data.pkg?.dependencies?.["@types/node"];
    const m = /(\d+)\./.exec(String(v ?? ""));
    if (m && Number(m[1]) !== hostMajor) out.push(`${repo}: @types/node ${v} is not the ${hostMajor}.x line of the host runtime`);
  }
  return out;
};

export const formatTable = ({ rows }, repoNames) => {
  const head = ["package".padEnd(22), "expected".padEnd(9), ...repoNames.map((r) => r.padEnd(10)), "status"].join(" ");
  const lines = [head];
  for (const r of rows) {
    const cells = repoNames.map((n) => (r.repos[n]?.declared === null ? "-" : r.repos[n]?.locked ?? r.repos[n]?.declared ?? "?").padEnd(10));
    lines.push([r.pkg.padEnd(22), r.want.padEnd(9), ...cells, r.problems.length ? "DRIFT" : "ok"].join(" "));
  }
  for (const r of rows) for (const p of r.problems) lines.push(`  ${r.pkg}: ${p}`);
  return lines.join("\n");
};

const gitJson = (dir, ref, file) => {
  const r = spawnSync("git", ["-C", dir, "show", `${ref}:${file}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
};

const parseArgs = (argv) => {
  const o = { repos: {}, ref: "origin/main", config: path.join(here, "..", "..", "versions.json"), warn: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") { const [n, p] = String(argv[++i] ?? "").split(/=(.+)/); if (n && p) o.repos[n] = p; }
    else if (a === "--ref") o.ref = argv[++i];
    else if (a === "--config") o.config = argv[++i];
    else if (a === "--warn") o.warn = true;
    else if (a === "--json") o.json = true;
  }
  return o;
};

export const main = (argv = process.argv.slice(2)) => {
  const o = parseArgs(argv);
  if (!Object.keys(o.repos).length) { console.error("usage: version-check.mjs --repo name=path [--repo ...] [--ref origin/main] [--config versions.json] [--warn] [--json]"); return 2; }
  let cfg;
  try { cfg = JSON.parse(readFileSync(o.config, "utf8")); } catch { console.error("cannot read the config (versions.json)"); return 2; }
  const repos = {};
  for (const [name, dir] of Object.entries(o.repos)) {
    const pkg = gitJson(dir, o.ref, "package.json");
    if (!pkg) { console.error(`${name}: cannot read package.json at ${o.ref}`); return 2; }
    repos[name] = { pkg, lock: gitJson(dir, o.ref, "package-lock.json") };
  }
  const result = compareVersions(repos, cfg.packages);
  const extra = nodeTypesMajorProblem(repos, cfg.hostNodeMajor ?? 22);
  const drift = result.drift || extra.length > 0;
  if (o.json) console.log(JSON.stringify({ drift, rows: result.rows, extra }, null, 2));
  else {
    console.log(formatTable(result, Object.keys(repos)));
    for (const x of extra) console.log(`  ${x}`);
    console.log(drift ? "DRIFT: shared package versions differ from the pinned set" : "ok: shared package versions match the pinned set");
  }
  return drift && !o.warn ? 1 : 0;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
