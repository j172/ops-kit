#!/usr/bin/env node
/**
 * Daily password scan of every branch on GitHub, cloud pushes included (Q2858; the scan at GitHub is off).
 * For each local clone: fetch all remote branches into refs/secret-scan/* (no branch and no remote-tracking ref changes),
 * scan the commits no earlier run has seen with the pre-push hook's own rules, and remember the tips.
 * Prints repository, branch, short SHA, file:line and rule. Never a value.
 *
 *   node scripts/ops/daily-secret-scan.mjs [--days 14] [--task] <repository path> ...
 * --task is for the scheduled run without a window: all output goes to ~/.ops-kit/secret-scan.log, and only a find, a failed
 * run or a missed day says something (a message box and ~/.ops-kit/secret-scan-ALERT.txt; counts only).
 * --days is used only for a repository that has no state yet. Exit 0 clean, 1 finds, 2 a repository could not be scanned.
 * State: ~/.ops-kit/secret-scan.json (per repository: tips and time of the last good run).
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanCommits } from "../hooks/pre-push-secret-scan.mjs";

const STATE_FILE = path.join(os.homedir(), ".ops-kit", "secret-scan.json");
const LOG_FILE = path.join(path.dirname(STATE_FILE), "secret-scan.log");
const ALERT_FILE = path.join(path.dirname(STATE_FILE), "secret-scan-ALERT.txt");
const MISSED_AFTER_MS = 26 * 60 * 60 * 1000;
const NAMESPACE = "refs/secret-scan/";
const CHUNK = 200;

// one git process at a time, one thread, and no housekeeping started by the fetch: the PC stays quiet
const QUIET = ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "pack.threads=1"];
const git = (args, input) => execFileSync("git", [...QUIET, ...args], { input, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
const lines = (s) => s.split("\n").filter(Boolean);

const readState = () => {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error; // a damaged state file must not silently narrow the scan
  }
};
const writeState = (state) => {
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
};

/** The hook's scan, in halves when a batch is too large to read at once. A single commit that large is named in `tooLarge`. */
const scanBatch = (commits, tooLarge) => {
  try {
    return scanCommits(commits);
  } catch (error) {
    if (!["ENOBUFS", "ERR_STRING_TOO_LONG"].includes(error.code)) throw error;
    if (commits.length < 2) {
      tooLarge.push(commits[0]);
      return [];
    }
    const half = Math.ceil(commits.length / 2);
    return [...scanBatch(commits.slice(0, half), tooLarge), ...scanBatch(commits.slice(half), tooLarge)];
  }
};

/** What the scheduled run has to say; an empty string means stay quiet. Counts only, never a value. */
export const alertText = ({ found, failed, missed }) =>
  [found && `${found} find(s)`, failed && `${failed} repository scan(s) failed`, missed && "no good run for over 26 hours before this one"]
    .filter(Boolean)
    .join("; ");

/** Scan the clone in the current folder. `before` is its state from the last good run, if any. */
export const scanRepository = (before, days) => {
  git(["fetch", "--quiet", "--no-tags", "--prune", "origin", `+refs/heads/*:${NAMESPACE}*`]);
  const tips = [...new Set(lines(git(["for-each-ref", "--format=%(objectname)", NAMESPACE])))];
  if (tips.length === 0) throw new Error("no branches fetched");
  // revisions go through stdin (hundreds of branches); options like --since are not accepted there
  const range = before ? [...tips, ...before.tips.map((t) => `^${t}`)] : tips;
  const since = before ? [] : [`--since=${days}.days.ago`];
  const commits = lines(git(["rev-list", "--ignore-missing", ...since, "--stdin"], `${range.join("\n")}\n`));
  const flagged = new Set();
  const tooLarge = [];
  for (let i = 0; i < commits.length; i += CHUNK) {
    for (const f of scanBatch(commits.slice(i, i + CHUNK), tooLarge)) flagged.add(commits.find((c) => c.startsWith(f.commit)));
  }
  // a chunk is read with one commit's allow-list; a find is judged again with its own commit's list
  const finds = [];
  for (const sha of flagged) {
    for (const f of scanCommits([sha])) {
      const on = lines(git(["for-each-ref", "--contains", sha, "--format=%(refname)", NAMESPACE])).map((r) => r.slice(NAMESPACE.length));
      const branch = on.includes("main") ? "main" : `${on[0] ?? "?"}${on.length > 1 ? ` (+${on.length - 1})` : ""}`;
      finds.push({ branch, commit: f.commit, file: f.file, line: f.line, rule: f.rule });
    }
  }
  return { tips, scanned: commits.length - tooLarge.length, finds, unscanned: tooLarge.map((c) => c.slice(0, 8)) };
};

if (process.argv[1]?.endsWith("daily-secret-scan.mjs")) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--days");
  const days = at < 0 ? 14 : Number(args.splice(at, 2)[1]);
  const taskAt = args.indexOf("--task");
  const task = taskAt >= 0;
  if (task) args.splice(taskAt, 1);
  if (args.length === 0 || !(days > 0)) {
    console.error("Usage: node scripts/ops/daily-secret-scan.mjs [--days 14] <repository path> ...");
    process.exit(2);
  }
  let failed = 0;
  let found = 0;
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const say = task ? (line) => appendFileSync(LOG_FILE, `${line}\n`) : (line) => console.log(line);
  if (task) say(`--- ${new Date().toISOString()}`);
  const state = readState();
  const missed = Object.values(state).some((v) => Date.now() - Date.parse(v.lastGoodRun) > MISSED_AFTER_MS);
  for (const dir of args.map((a) => path.resolve(a))) {
    const name = path.basename(dir).toLowerCase();
    try {
      process.chdir(dir);
      const r = scanRepository(state[name], days);
      say(`${name}: ${r.scanned} new commit(s), ${r.finds.length} find(s)`);
      for (const f of r.finds) say(`  FIND ${name} ${f.branch} ${f.commit} ${f.file}:${f.line} rule ${f.rule}`);
      found += r.finds.length;
      // tips move on only after a complete scan; a failed run is scanned again next time
      if (r.unscanned.length) throw new Error(`too large to scan: commit(s) ${r.unscanned.join(" ")}`);
      state[name] = { tips: r.tips, lastGoodRun: new Date().toISOString(), finds: r.finds.length };
      writeState(state);
    } catch (error) {
      failed++;
      say(`${name}: SCAN FAILED (${String(error?.message).split("\n")[0]})`);
    }
  }
  const text = alertText({ found, failed, missed });
  if (task && text) {
    const message = `Password scan: ${text}. Details: ${LOG_FILE}`;
    writeFileSync(ALERT_FILE, `${new Date().toISOString()} ${message}\n`);
    try {
      execFileSync("msg", ["*", "/TIME:86400", message], { stdio: "ignore" });
    } catch {
      say("the message box could not be shown; see the alert file");
    }
  }
  process.exit(failed ? 2 : found ? 1 : 0);
}
