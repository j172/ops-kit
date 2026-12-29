#!/usr/bin/env node
/**
 * Git pre-push hook (Q2803). One file, no dependencies: the same hook for every repository. It refuses
 * (1) every push, force push and delete of main: main changes only through a merged pull request (GitHub itself does not enforce it here);
 * (2) a push that would add a secret-looking literal, or add to an environment file (only *.example, *.sample and *.template pass:
 *     the values there stand without quotes, and a password without a digit cannot be recognised by its shape).
 * Looks at every commit the remote does not have yet (not only the end result: a key added and removed again is still in history).
 * Prints file, line, rule and commit, never a value. Any failure to look blocks the push.
 * Allow-list: read from the pushed commit, scripts/audit/secret-literal-allowlist.json or .secret-scan-allowlist.json.
 * An entry is { file, rule, reason } and covers that rule in the whole file. With "text" (8 characters or more, for example a made-up host) it covers
 * only a finding whose secret (or the host after it) holds that exact text; a "text" that cannot be used makes the entry count for nothing.
 * Installed by install-pre-push-secret-scan.mjs. The wrapper calls it as: --hook <remote name> <remote url>, refs on stdin.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ALLOWLISTS = ["scripts/audit/secret-literal-allowlist.json", ".secret-scan-allowlist.json"];
const ZERO = /^0+$/;

/* Rules: health's secret literal scan (a change there has to be copied here), plus the provider, address and NAME_KEY=value rules below. */
const SKIP_FILE = /(^|\/)(node_modules|\.next|\.git)\/|\.(png|jpe?g|webp|gif|ico|svg|woff2?|ttf|pdf|zip|gz|lock|map|avif|bmp|mp3|mp4|webm|zst)$|(^|\/)package-lock\.json$/i;

const FALLBACK = /(?:\|\||\?\?)\s*(["'`])([A-Za-z0-9_\-+/=.]{16,})\1/g;

const looksLikePathOrUrl = (v) => /^(https?:|\.{0,2}\/)/i.test(v) || /\.(json|js|mjs|ts|tsx|csv|png|jpg|svg|html|xml|md|txt)$/i.test(v);

/** Letters and digits both present, and not a plain camelCase identifier: that is what a generated key looks like. */
const looksLikeKey = (v) => /[A-Za-z]/.test(v) && /\d/.test(v) && !/^[a-z]+[A-Z]/.test(v);

/** @returns {{ line: number, length: number }[]} */
const findSecretFallbackLiterals = (source) => {
  const out = [];
  FALLBACK.lastIndex = 0;
  let m;
  while ((m = FALLBACK.exec(source))) {
    const value = m[2];
    if (looksLikePathOrUrl(value) || !looksLikeKey(value)) continue;
    out.push({ line: source.slice(0, m.index).split(/\r?\n/).length, length: value.length });
  }
  return out;
};

/** [rule, regex applied per line]. Regexes only decide; the value is never kept. */
const RULES = [
  ["private-key-block", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  [
    "token-prefix",
    /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,}|xox[abpr]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|sk-[A-Za-z0-9]{32,}|EAA[A-Za-z0-9]{60,}|glpat-[A-Za-z0-9_-]{20,})\b/,
  ],
  ["provider-key", /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{20,}|apify_api_[A-Za-z0-9]{20,}|[sr]k_live_[A-Za-z0-9]{16,})/],
  ["telegram-bot-token", /(?<!\d)\d{8,10}:AA[A-Za-z0-9_-]{30,}/],
  [
    "url-password",
    /\b(?:mysql|mariadb|postgres(?:ql)?|ftps?|sftp|mongodb(?:\+srv)?|redis|amqps?|smtps?|https?):\/\/[^\s:/@"'`$<{]+:(?!(?:pass(?:word)?|secret|example|changeme|placeholder|xxx+|\*+)@)[^\s@/"'`$<{]{6,}@/i,
  ],
  [
    "named-assignment",
    /\b[A-Za-z_]*(?:api[_-]?key|secret|token|passwd|password|private[_-]?key|access[_-]?key)[A-Za-z_]*\s*[:=]\s*(["'`])(?![^"'`]*(?:\$\{|example|placeholder|changeme|xxx|your[_-]|<))(?=[^"'`]*\d)(?=[^"'`]*[A-Za-z])[A-Za-z0-9_\-+/=.]{20,}\1/i,
  ],
];

/** Workflow files (owner Q1499 point 3): a token-like key set to a literal instead of a secrets/vars/env read. YAML values are usually unquoted, so the generic rules miss them. */
const WORKFLOW_FILE = /^\.github\/(workflows|actions)\/.+\.ya?ml$/i;
const WORKFLOW_LITERAL = /^\s*(?:-\s*)?["']?[A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*["']?\s*:\s*(["']?)(?!\$\{|\$[A-Za-z_]|<|\s)([^\s"'#]{12,})\1\s*(?:#.*)?$/i;
const scanWorkflowText = (text, onlyLines = null) => {
  const out = [];
  text.split(/\r?\n/).forEach((l, i) => {
    if (onlyLines && !onlyLines.has(i + 1)) return;
    const m = WORKFLOW_LITERAL.exec(l);
    if (m && /\d/.test(m[2]) && !/^(true|false|none|null|example|placeholder|changeme)/i.test(m[2])) out.push({ rule: "workflow-token-literal", line: i + 1 });
  });
  return out;
};

/** NAME_PASSWORD / _SECRET / _TOKEN / _KEY = a literal, unquoted or quoted, in scripts and settings files (yml has its own rule too). */
const ENV_FILE = /\.(sh|bash|ps1|psm1|cmd|bat|ya?ml|json|toml|ini|conf|cfg|service)$|(^|\/)(Dockerfile|Makefile)$/i;
const ENV_LITERAL = /(?:^|[\s;{,("'])(?:\$env:)?([A-Z][A-Z0-9_]*_(?:PASSWORD|SECRET|TOKEN|KEY))["']?\s*[:=]\s*(["']?)([^\s"'`$<{}%;,]{8,})\2(?=$|[\s;,})])/;
/** Public by design, or plainly not a value: the IndexNow key, site keys, verification codes, file paths, stand-ins. */
const PUBLIC_NAME = /INDEXNOW|PUBLIC|VERIF|SITE_KEY|CACHE_KEY|PRIMARY_KEY/;
const NOT_A_VALUE = /placeholder|example|changeme|dummy|fake|test|xxx|^your|^https?:|^[.~]{0,2}[\/\\]|\.(json|txt|pem|key|env|m?js|ya?ml)$/i;

export const scanEnvText = (text, onlyLines = null) => {
  const out = [];
  text.split(/\r?\n/).forEach((l, i) => {
    if (onlyLines && !onlyLines.has(i + 1)) return;
    const m = ENV_LITERAL.exec(l);
    if (m && !PUBLIC_NAME.test(m[1]) && !NOT_A_VALUE.test(m[3]) && /\d/.test(m[3]) && /[A-Za-z]/.test(m[3])) out.push({ rule: "env-literal", line: i + 1 });
  });
  return out;
};

/**
 * Stricter, for the release configs that pass by name: they hold no secrets at all, so any literal under a secret's name is
 * refused, with or without a digit. Paths, references to other variables and stand-ins are not values.
 */
const CONFIG_ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z0-9_]*(?:PASSWORD|PASSWD|PASS|PWD|SECRET|TOKEN|KEY|CREDENTIALS?))\s*=\s*(["']?)(.*?)\2\s*(?:\s#.*)?$/i;
const CONFIG_HARMLESS = /^$|^[$<%]|^(?:[.~]{0,2}[\/\\]|[A-Za-z]:[\/\\])|\.(pem|key|json|txt)$|^(true|false|none|null|changeme|placeholder|example)$/i;
export const scanConfigText = (text, onlyLines = null) => {
  const out = [];
  text.split(/\r?\n/).forEach((l, i) => {
    if (onlyLines && !onlyLines.has(i + 1)) return;
    const m = CONFIG_ASSIGNMENT.exec(l);
    if (m && !PUBLIC_NAME.test(m[1].toUpperCase()) && !CONFIG_HARMLESS.test(m[3].trim())) out.push({ rule: "env-literal", line: i + 1 });
  });
  return out;
};

/** @returns {{rule:string,line:number}[]} for one file's text; onlyLines (Set of 1-based numbers) limits it to added lines. */
export const scanText = (text, onlyLines = null) => {
  const out = [];
  text.split(/\r?\n/).forEach((l, i) => {
    if (onlyLines && !onlyLines.has(i + 1)) return;
    for (const [rule, re] of RULES) if (re.test(l)) out.push({ rule, line: i + 1 });
  });
  for (const f of findSecretFallbackLiterals(text)) if (!onlyLines || onlyLines.has(f.line)) out.push({ rule: "fallback-literal", line: f.line });
  return out;
};

const git = (args, input) => execFileSync("git", ["-c", "core.quotePath=false", ...args], { input, maxBuffer: 512 * 1024 * 1024 });
const text = (args, input) => git(args, input).toString("utf8");

/** False also when the remote commit is not known here: then the push would overwrite something we have not seen. */
const isAncestor = (older, newer) => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", older, newer], { stdio: "ignore" });
    return true;
  } catch {
    // exit code 1 or an unknown commit: not an ancestor
    return false;
  }
};

/** Commits of one pushed ref that the remote does not have. */
const newCommits = (localSha, remoteSha, remote) => {
  const known = text(["for-each-ref", "--count=1", `refs/remotes/${remote}`]).trim();
  const have = [known ? `--remotes=${remote}` : "--remotes", ...(ZERO.test(remoteSha) ? [] : [remoteSha])];
  return text(["rev-list", "--ignore-missing", localSha, "--not", ...have]).split("\n").filter(Boolean);
};

/** "b/path" as git writes it after +++, with its optional quotes and trailing tab. */
const pathOf = (raw) => {
  let p = raw.replace(/\t$/, "");
  if (p.startsWith('"')) p = p.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return p.startsWith("b/") ? p.slice(2) : null;
};

/** Map "commit path" -> Set of added line numbers. Merge commits show only what was changed by hand while merging. */
export const addedByCommit = (patch) => {
  const map = new Map();
  let commit = null;
  let file = null;
  let next = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (oldLeft > 0 && line.startsWith("-")) {
      oldLeft--;
    } else if (newLeft > 0 && line.startsWith("+")) {
      newLeft--;
      if (file) {
        const key = `${commit} ${file}`;
        if (!map.has(key)) map.set(key, new Set());
        map.get(key).add(next);
      }
      next++;
    } else if (line.startsWith("\u0001")) {
      commit = line.slice(1).trim();
      file = null;
    } else if (line.startsWith("+++ ")) {
      file = pathOf(line.slice(4));
    } else {
      const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (h) {
        oldLeft = Number(h[1] ?? 1);
        next = Number(h[2]);
        newLeft = Number(h[3] ?? 1);
      }
    }
  }
  return map;
};

/** Contents of many "commit:path" blobs with one git process. */
const readBlobs = (names) => {
  const out = git(["cat-file", "--batch"], `${names.join("\n")}\n`);
  let at = 0;
  return names.map((name) => {
    const end = out.indexOf(10, at);
    const header = out.subarray(at, end).toString("utf8");
    const size = / blob (\d+)$/.exec(header);
    if (!size) {
      // a submodule entry is not a file; anything else that cannot be read blocks the push
      if (/ commit \d+$/.test(header)) {
        at = end + 1 + Number(header.split(" ").pop()) + 1;
        return "";
      }
      if (/ missing$/.test(header)) throw new Error(`cannot read a pushed file (${name.slice(41)})`);
      throw new Error("cannot read a pushed object");
    }
    const body = out.subarray(end + 1, end + 1 + Number(size[1]));
    at = end + 1 + Number(size[1]) + 1;
    return body.toString("utf8");
  });
};

/** Where the rule's secret stands on this line: the match and the host after it, or for the assignment rules the value only. */
const secretSpans = (rule, line) => {
  const all = (re) => [...line.matchAll(new RegExp(re.source, [...new Set(`${re.flags}dg`)].join("")))];
  const value = (re, group) => all(re).map((m) => m.indices[group]);
  if (rule === "fallback-literal") return value(FALLBACK, 2);
  if (rule === "env-literal") return [...value(ENV_LITERAL, 3), ...value(CONFIG_ASSIGNMENT, 3)];
  if (rule === "workflow-token-literal") return value(WORKFLOW_LITERAL, 2);
  const re = RULES.find(([name]) => name === rule)?.[1];
  if (!re) return [];
  return all(re).map((m) => [m.index, m.index + m[0].length + /^[^\s"'`/?#]*/.exec(line.slice(m.index + m[0].length))[0].length]);
};

/** Does this entry cover this finding? Without "text": file and rule. With it: also every match of the rule on that line holds (part of) that exact text. */
const covers = (entry, file, finding, line) => {
  if (entry.file !== file || entry.rule !== finding.rule) return false;
  if (entry.text === undefined) return true;
  if (typeof entry.text !== "string" || entry.text.trim().length < 8) return false;
  // the text stands by itself: "db.invalid" is not inside "db.invalid.example.com" or "mydb.invalid"
  const exact = new RegExp(`(?<![\\w-]|\\w\\.)${entry.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.\\w)`, "g");
  const places = [...line.matchAll(exact)].map((m) => [m.index, m.index + m[0].length]);
  const spans = secretSpans(finding.rule, line);
  return spans.length > 0 && spans.every(([from, to]) => places.some(([start, end]) => start < to && end > from));
};

const allowlistAt = (commit) => {
  const entries = [];
  for (const path of ALLOWLISTS) {
    if (!text(["ls-tree", "--name-only", commit, "--", path]).trim()) continue;
    entries.push(...JSON.parse(text(["show", `${commit}:${path}`])));
  }
  return entries.filter((e) => e.file && e.rule && String(e.reason ?? "").trim());
};

/** Environment files hold real values: refused by name. */
const SECRET_FILE = /(^|\/)\.env(\.[^/]*)?$|\.env$/i;
const EXAMPLE_FILE = /\.(example|sample|template)$/i;
/** Tracked release settings without secrets (owner 12-26): the name passes, the content is still scanned. */
const RELEASE_CONFIG = /(^|\/)scripts\/deploy\/release-config\.[a-z0-9-]+\.env$/;

/** Left out of the diff itself, so that a commit full of pictures stays fast. */
const BINARY_EXCLUDES = ["png", "jpg", "jpeg", "webp", "gif", "ico", "woff", "woff2", "ttf", "pdf", "zip", "gz", "avif", "bmp", "mp3", "mp4", "webm", "zst"].map((e) => `:(exclude,icase,glob)**/*.${e}`);

export const scanCommits = (commits) => {
  if (commits.length === 0) return [];
  const patch = text(
    ["log", "--stdin", "--no-walk=unsorted", "--format=%x01%H", "-p", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv",
      "--text", "--no-renames", "--diff-merges=remerge", "--src-prefix=a/", "--dst-prefix=b/", "--", ".", ...BINARY_EXCLUDES],
    `${commits.join("\n")}\n`,
  );
  const added = [...addedByCommit(patch)].filter(([key]) => !SKIP_FILE.test(key.slice(41)));
  const names = added.map(([key]) => `${key.slice(0, 40)}:${key.slice(41)}`);
  const blobs = names.length ? readBlobs(names) : [];
  const allow = allowlistAt(commits[0]);
  const findings = [];
  added.forEach(([key, lines], i) => {
    const content = blobs[i];
    const file = key.slice(41);
    // a release config with NUL bytes cannot be scanned line by line, so it stays refused
    const releaseConfig = RELEASE_CONFIG.test(file) && !content.includes("\u0000");
    const refused = SECRET_FILE.test(file) && !EXAMPLE_FILE.test(file) && !releaseConfig;
    // the name alone decides for an environment file, so this comes before the binary check (a UTF-16 file has NUL bytes)
    if (!refused && content.includes("\u0000")) return;
    const found = refused ? [{ rule: "env-file", line: Math.min(...lines) }] : scanText(content, lines);
    if (WORKFLOW_FILE.test(file)) found.push(...scanWorkflowText(content, lines));
    if (ENV_FILE.test(file)) found.push(...scanEnvText(content, lines));
    if (releaseConfig) found.push(...scanConfigText(content, lines));
    const rows = content.split(/\r?\n/);
    for (const f of found) {
      if (!allow.some((a) => covers(a, file, f, rows[f.line - 1] ?? ""))) findings.push({ file, line: f.line, rule: f.rule, commit: key.slice(0, 8) });
    }
  });
  return findings;
};

/** Why a ref line may not change main, or null. Git gives: local ref, local sha, remote ref, remote sha. */
export const mainRefusal = (refLines) => {
  for (const ref of refLines.split("\n").filter(Boolean)) {
    const [, localSha, remoteRef, remoteSha] = ref.trim().split(" ");
    if (remoteRef !== "refs/heads/main") continue;
    if (ZERO.test(localSha)) return "deleting main is not allowed";
    if (!ZERO.test(remoteSha) && !isAncestor(remoteSha, localSha)) return "a force push to main is not allowed";
    return "a direct push to main is not allowed";
  }
  return null;
};

export const run = (refLines, remote) => {
  const findings = [];
  for (const ref of refLines.split("\n").filter(Boolean)) {
    const [, localSha, , remoteSha] = ref.trim().split(" ");
    if (ZERO.test(localSha)) continue; // deleting a branch sends no content
    findings.push(...scanCommits(newCommits(localSha, remoteSha, remote)));
  }
  return findings;
};

// The wrapper's fixed first argument starts the check. No path comparison: a mismatch there would end silently with "allowed".
if (process.argv[2] === "--hook") {
  try {
    const refLines = readFileSync(0, "utf8");
    const refusal = mainRefusal(refLines);
    if (refusal) {
      console.error(`PUSH BLOCKED: ${refusal}. Nothing was sent.`);
      console.error("Push your own branch and open a pull request; main changes only when a pull request is merged.");
      process.exit(1);
    }
    const findings = run(refLines, process.argv[3] ?? "origin");
    if (findings.length === 0) process.exit(0);
    console.error(`PUSH BLOCKED: ${findings.length} line(s) look like a password, key or token. Nothing was sent.`);
    for (const f of findings) console.error(`  ${f.file}:${f.line}  rule ${f.rule}  commit ${f.commit}`);
    console.error("Take the value out of every commit listed (a new commit on top is not enough), then push again.");
    console.error("If it was a real secret, treat it as leaked and have it replaced. A made-up value in a test needs an allow-list entry with a reason.");
    process.exit(1);
  } catch (error) {
    console.error(`PUSH BLOCKED: the check could not run (${error?.message?.split("\n")[0] ?? "error"}). Nothing was sent.`);
    process.exit(1);
  }
}
