#!/usr/bin/env node
/**
 * Daily password scan of every branch on GitHub, cloud pushes included (Q2858; the scan at GitHub is off).
 * For each local clone: fetch all remote branches into refs/secret-scan/* (no branch and no remote-tracking ref changes),
 * scan the commits no earlier run has seen with the pre-push hook's own rules, and remember the tips.
 * Prints repository, branch, short SHA, file:line and rule. Never a value.
 * A repository gets at most 10 minutes: the fetch half of it, and one retry. A fetch over its time is ended with its own child
 * processes, nothing else. A repository whose fetch failed twice is named "NOT scanned", never "0 find(s)". Git and the
 * credential manager may not ask for a sign-in, so no window opens.
 * It stops itself after 45 minutes (the task is killed, silently, after 60): the position is saved after every batch, so the
 * next run goes on there, and a repository that is not done is logged as "not finished: <name>" and said aloud. mall goes last.
 *
 *   node scripts/ops/daily-secret-scan.mjs [--days 14] [--task] <repository path> ...
 * --task is for the scheduled run without a window: all output goes to ~/.ops-kit/secret-scan.log, and only a find, a failed
 * run or a missed day says something (a message box and ~/.ops-kit/secret-scan-ALERT.txt; counts only).
 * The scheduled run also writes ~/.ops-kit/secret-scan-report.txt (or SECRET_SCAN_REPORT): counts per repository only. It is
 * written before the first repository and after each one, so a run that was killed still says it did not finish.
 * --days is used only for a repository that has no state yet. Exit 0 clean, 1 finds, 2 a repository could not be scanned.
 * State: ~/.ops-kit/secret-scan.json (per repository: tips and time of the last good run).
 * A commit too large to read stays in that file under the repository's "tooLarge", and the repository is named every day, until someone
 * has read that commit by hand and taken its entry out. That is on purpose: it is never called clean by itself.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanCommits } from "../hooks/pre-push-secret-scan.mjs";

const STATE_FILE = path.join(os.homedir(), ".ops-kit", "secret-scan.json");
const LOG_FILE = path.join(path.dirname(STATE_FILE), "secret-scan.log");
const ALERT_FILE = path.join(path.dirname(STATE_FILE), "secret-scan-ALERT.txt");
const REPORT_FILE = process.env.SECRET_SCAN_REPORT || path.join(path.dirname(STATE_FILE), "secret-scan-report.txt");
const MISSED_AFTER_MS = 26 * 60 * 60 * 1000;
const NAMESPACE = "refs/secret-scan/";
const CHUNK = 20; // small, so the deadline is looked at often
const STOP_AFTER_MS = Number(process.env.SECRET_SCAN_STOP_MINUTES || 45) * 60 * 1000;

const REPO_MS = Number(process.env.SECRET_SCAN_REPO_MINUTES || 10) * 60 * 1000;
const FETCH_TRIES = 2;
// never a sign-in window or a question nobody is there to answer
const NO_PROMPT = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "" };
NO_PROMPT.GIT_SSH_COMMAND ||= "ssh -o BatchMode=yes";

// one git process at a time, one thread, and no housekeeping started by the fetch: the PC stays quiet
const QUIET = ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "pack.threads=1"];
const git = (args, input, timeout) => execFileSync("git", [...QUIET, ...args], { input, timeout, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
const lines = (s) => s.split("\n").filter(Boolean);

/** Ends this child and what it started (git-remote-https, index-pack); no other git on the PC. */
const endTree = (child) => {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL"); // already gone
  }
};

// git's own messages are not repeated: a remote address may hold a token
const fetchOnce = (ms) =>
  new Promise((resolve, reject) => {
    const args = [...QUIET, "fetch", "--quiet", "--no-tags", "--prune", "origin", `+refs/heads/*:${NAMESPACE}*`];
    const child = spawn("git", args, { env: NO_PROMPT, stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      endTree(child);
    }, ms);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`git could not start (${error.code})`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (late) reject(new Error(`fetch ran past ${Math.ceil(ms / 1000)} s`));
      else if (code === 0) resolve();
      else reject(new Error(`fetch failed, git exit ${code}`));
    });
  });

export class NotScanned extends Error {}

const fetchAll = async (deadline) => {
  let why;
  for (let attempt = 0; attempt < FETCH_TRIES; attempt++) {
    const ms = Math.min(REPO_MS / FETCH_TRIES, deadline - Date.now());
    if (ms <= 0) break;
    try {
      return await fetchOnce(ms);
    } catch (error) {
      why = error.message;
    }
  }
  throw new NotScanned(why ? `${why}, also on the retry` : "no time left");
};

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
export const alertText = ({ found, failed, missed, unfinished = [], notScanned = [], noReport = false }) =>
  [found && `${found} find(s)`, failed && `${failed} repository scan(s) failed`, notScanned.length && `NOT scanned: ${notScanned.join(", ")}`, unfinished.length && `not finished: ${unfinished.join(", ")}`, missed && "no good run for over 26 hours before this one", noReport && "the report file could not be written"]
    .filter(Boolean)
    .join("; ");

/** Commits of `left` that are still in the clone: a deleted branch may have taken some away since they were listed. */
const stillThere = (left) =>
  left.length ? lines(git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${left.join("\n")}\n`)).filter((l) => l.endsWith(" commit")).map((l) => l.split(" ")[0]) : [];

const judge = (flagged) => {
  const finds = [];
  // a batch is read with one commit's allow-list; a find is judged again with its own commit's list
  for (const sha of flagged) {
    for (const f of scanCommits([sha])) {
      const on = lines(git(["for-each-ref", "--contains", sha, "--format=%(refname)", NAMESPACE])).map((r) => r.slice(NAMESPACE.length));
      const branch = on.includes("main") ? "main" : `${on[0] ?? "?"}${on.length > 1 ? ` (+${on.length - 1})` : ""}`;
      finds.push({ branch, commit: f.commit, file: f.file, line: f.line, rule: f.rule });
    }
  }
  return finds;
};

/**
 * Scan the clone in the current folder. `before` is its state, if any: the tips of the last complete scan, and `pending`
 * (the list still to read) when an earlier run stopped half way. `save` is called after every batch with the new state,
 * after `report` has had that batch's finds. Returns { done, scanned, finds, left, unscanned }.
 */
export const scanRepository = async (before, days, { deadline = Infinity, save = () => {}, report = () => {} } = {}) => {
  const repoDeadline = Math.min(deadline, Date.now() + REPO_MS); // the fetch and the reading share the repository's time
  await fetchAll(deadline);
  const tips = [...new Set(lines(git(["for-each-ref", "--format=%(objectname)", NAMESPACE])))];
  if (tips.length === 0) throw new Error("no branches fetched");
  let state = before ?? {};
  let scanned = 0;
  let found = 0;
  // at most twice: an earlier run's list first, then what was pushed since that list was made
  for (let round = 0; round < 2; round++) {
    let pending = state.pending;
    if (!pending) {
      // revisions go through stdin (hundreds of branches); options like --since are not accepted there
      const range = state.tips ? [...tips, ...state.tips.map((t) => `^${t}`)] : tips;
      const since = state.tips ? [] : [`--since=${days}.days.ago`];
      pending = { tips, left: lines(git(["rev-list", "--ignore-missing", ...since, "--stdin"], `${range.join("\n")}\n`)) };
    }
    const resumed = Boolean(state.pending);
    let left = stillThere(pending.left);
    const tooLarge = [...(state.tooLarge ?? [])];
    while (left.length && Date.now() < repoDeadline) {
      const batch = left.slice(0, CHUNK);
      const large = [];
      const flagged = new Set();
      for (const f of scanBatch(batch, large)) flagged.add(batch.find((c) => c.startsWith(f.commit)));
      const finds = judge(flagged);
      report(finds);
      found += finds.length;
      scanned += batch.length - large.length;
      tooLarge.push(...large.map((c) => c.slice(0, 8)));
      left = left.slice(batch.length);
      state = { ...state, pending: { tips: pending.tips, left }, ...(tooLarge.length ? { tooLarge } : {}) };
      save(state);
    }
    if (left.length) return { done: false, scanned, finds: found, left: left.length, unscanned: tooLarge };
    // the tips move only when every commit of the list was read
    state = { tips: pending.tips, lastGoodRun: new Date().toISOString(), finds: found, ...(tooLarge.length ? { tooLarge } : {}) };
    save(state);
    if (!resumed) break;
  }
  return { done: true, scanned, finds: found, left: 0, unscanned: state.tooLarge ?? [] };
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
  const unfinished = [];
  const notScanned = [];
  const deadline = Date.now() + STOP_AFTER_MS;
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const say = task ? (line) => appendFileSync(LOG_FILE, `${line}\n`) : (line) => console.log(line);
  if (task) say(`--- ${new Date().toISOString()}`);
  const started = new Date().toISOString();
  // mall is the large one: it goes last, so the others are done first
  const dirs = args.map((a) => path.resolve(a)).sort((a, b) => Number(path.basename(a).toLowerCase() === "mall") - Number(path.basename(b).toLowerCase() === "mall"));
  const counts = new Map(dirs.map((d) => [path.basename(d).toLowerCase(), "NOT scanned"]));
  let noReport = false;
  const report = (status) => {
    if (!task) return;
    try {
      writeFileSync(REPORT_FILE, `Password scan started ${started}: ${status}\n${[...counts].map(([name, text]) => `${name}: ${text}`).join("\n")}\n`);
      noReport = false;
    } catch (error) {
      // the scan matters more than its report: go on, and let the alert say it (an old report may still lie there)
      if (!noReport) say(`the report could not be written (${error.code ?? "error"})`);
      noReport = true;
    }
  };
  report("NOT finished (still running, or it was stopped)");
  const state = readState();
  const missed = Object.values(state).some((v) => Date.now() - Date.parse(v.lastGoodRun) > MISSED_AFTER_MS);
  for (const dir of dirs) {
    const name = path.basename(dir).toLowerCase();
    const notFinished = (why) => {
      unfinished.push(name);
      counts.set(name, `NOT fully scanned (${why})`);
      say(`not finished: ${name} (${why})`);
    };
    report("NOT finished (still running, or it was stopped)");
    try {
      if (Date.now() >= deadline) {
        notScanned.push(name);
        say(`${name}: NOT scanned (no time left)`);
        counts.set(name, "NOT scanned (no time left)");
        continue;
      }
      process.chdir(dir);
      const r = await scanRepository(state[name], days, {
        deadline,
        report: (finds) => {
          for (const f of finds) say(`  FIND ${name} ${f.branch} ${f.commit} ${f.file}:${f.line} rule ${f.rule}`);
          found += finds.length;
        },
        save: (next) => {
          state[name] = next;
          writeState(state);
        },
      });
      // "0 find(s)" is said only of a repository that was read to the end
      if (r.done) {
        say(`${name}: ${r.scanned} new commit(s), ${r.finds} find(s)`);
        counts.set(name, `${r.scanned} new commit(s), ${r.finds} find(s)`);
      } else notFinished(`${r.scanned} commit(s) read, ${r.left} left for the next run`);
      if (r.unscanned.length) throw new Error(`too large to scan: commit(s) ${r.unscanned.join(" ")}`);
    } catch (error) {
      if (error instanceof NotScanned) {
        notScanned.push(name);
        say(`${name}: NOT scanned (${error.message})`);
        counts.set(name, `NOT scanned (${error.message})`);
        continue;
      }
      if (error?.code === "ETIMEDOUT") {
        notFinished("a git step ran past the time limit");
        continue;
      }
      failed++;
      say(`${name}: SCAN FAILED (${String(error?.message).split("\n")[0]})`);
      counts.set(name, "SCAN FAILED, see the log");
    }
  }
  report(failed || unfinished.length || notScanned.length ? "NOT complete" : "complete");
  const text = alertText({ found, failed, missed, unfinished, notScanned, noReport });
  if (task && text) {
    const message = `Password scan: ${text}. Details: ${LOG_FILE}`;
    writeFileSync(ALERT_FILE, `${new Date().toISOString()} ${message}\n`);
    try {
      if (!process.env.SECRET_SCAN_NO_BOX) execFileSync("msg", ["*", "/TIME:86400", message], { stdio: "ignore" }); // tests set it
    } catch {
      say("the message box could not be shown; see the alert file");
    }
  }
  process.exit(failed || unfinished.length || notScanned.length ? 2 : found ? 1 : 0);
}
