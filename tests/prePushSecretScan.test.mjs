// The hook is driven by real git pushes into a throw-away bare repository. Keys are built at run time, so this file holds none.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanEnvText, scanText } from "../scripts/hooks/pre-push-secret-scan.mjs";

const INSTALLER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "hooks", "install-pre-push-secret-scan.mjs");
const KEY = `ghp_${"a1B2".repeat(9)}`;
const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmpdir(), "no-such-gitconfig") };

const setup = (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "prepush-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, "work");
  const git = (dir, ...args) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", env: ENV });
  const ok = (dir, ...args) => {
    const r = git(dir, ...args);
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const commit = (dir, file, content) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
    ok(dir, "add", "--", file);
    ok(dir, "commit", "-q", "-m", file);
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", path.join(root, "remote.git")], { env: ENV });
  execFileSync("git", ["init", "-q", "-b", "main", work], { env: ENV });
  ok(work, "remote", "add", "origin", path.join(root, "remote.git"));
  commit(work, "a.txt", "hello\n");
  ok(work, "push", "-q", "origin", "main");
  execFileSync(process.execPath, [INSTALLER, work], { env: ENV });
  // main exists at the remote from here on; all work happens on a branch of its own
  ok(work, "switch", "-q", "-c", "lane");
  return { root, work, git, ok, commit };
};

const assertBlocked = (result, file, line) => {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PUSH BLOCKED: \d+ line/);
  assert.match(result.stderr, new RegExp(`${file}:${line}  rule token-prefix  commit [0-9a-f]{8}`));
  assert.ok(!`${result.stdout}${result.stderr}`.includes(KEY.slice(0, 12)), "the value is never printed");
};

test("a normal push passes, a new branch works, a deleted branch works", (t) => {
  const { work, ok, commit } = setup(t);
  commit(work, "b.txt", "more\n");
  ok(work, "push", "-q", "origin", "lane");
  commit(work, "c d.txt", "and more\n");
  ok(work, "push", "-q", "origin", "lane", "lane:second");
  ok(work, "push", "-q", "origin", "--delete", "second");
});

test("a force push of an own branch is allowed", (t) => {
  const { work, ok, commit } = setup(t);
  commit(work, "b.txt", "one\n");
  ok(work, "push", "-q", "origin", "lane");
  ok(work, "commit", "-q", "--amend", "-m", "other");
  ok(work, "push", "-q", "--force", "origin", "lane");
});

test("main: a direct push, a force push and a delete are refused, and main stays as it was", (t) => {
  const { work, git, ok, commit } = setup(t);
  const before = ok(work, "ls-remote", "origin", "refs/heads/main");
  const refused = (result, why) => {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, why);
    assert.match(result.stderr, /open a pull request/);
  };
  commit(work, "b.txt", "more\n");
  refused(git(work, "push", "origin", "lane:main"), /direct push to main is not allowed/);
  ok(work, "switch", "-q", "--orphan", "rewritten");
  commit(work, "n.txt", "new history\n");
  refused(git(work, "push", "--force", "origin", "rewritten:main"), /force push to main is not allowed/);
  refused(git(work, "push", "origin", "--delete", "main"), /deleting main is not allowed/);
  assert.equal(ok(work, "ls-remote", "origin", "refs/heads/main"), before);
});

test("a made-up key blocks, on the current branch and on a new one, and nothing arrives", (t) => {
  const { work, git, ok, commit } = setup(t);
  const before = ok(work, "ls-remote", "origin");
  commit(work, "lib/x.mjs", `const a = 1;\nconst k = "${KEY}";\n`);
  assertBlocked(git(work, "push", "origin", "lane"), "lib/x.mjs", 2);
  assertBlocked(git(work, "push", "origin", "lane:brand-new"), "lib/x.mjs", 2);
  assert.equal(ok(work, "ls-remote", "origin"), before);
});

test("a key added and removed again still blocks, and so does one typed in while merging", (t) => {
  const { work, git, ok, commit } = setup(t);
  commit(work, "y.txt", `${KEY}\n`);
  commit(work, "y.txt", "gone\n");
  assertBlocked(git(work, "push", "origin", "lane"), "y.txt", 1);

  ok(work, "switch", "-q", "-c", "merge-topic", "main");
  commit(work, "m.txt", "ours\n");
  ok(work, "switch", "-q", "-c", "side", "main");
  commit(work, "m.txt", "theirs\n");
  ok(work, "switch", "-q", "merge-topic");
  assert.notEqual(git(work, "merge", "side").status, 0);
  writeFileSync(path.join(work, "m.txt"), `resolved ${KEY}\n`);
  ok(work, "add", "m.txt");
  ok(work, "commit", "-q", "--no-edit");
  assertBlocked(git(work, "push", "origin", "merge-topic"), "m.txt", 1);
});

test("another worktree of the same repository is checked too", (t) => {
  const { root, work, git, ok, commit } = setup(t);
  const second = path.join(root, "second");
  ok(work, "worktree", "add", "-q", "-b", "from-second", second);
  commit(second, "z.txt", `${KEY}\n`);
  assertBlocked(git(second, "push", "origin", "from-second"), "z.txt", 1);
});

test("an allow-list entry with a reason in the pushed commit lets that file through", (t) => {
  const { work, ok, commit } = setup(t);
  commit(work, "fixture.test.mjs", `const k = "${KEY}";\n`);
  commit(work, ".secret-scan-allowlist.json", JSON.stringify([{ file: "fixture.test.mjs", rule: "token-prefix", reason: "made-up test value" }]));
  ok(work, "push", "-q", "origin", "lane");
});

test("a file that is only removed, a tag and a picture do not block", (t) => {
  const { work, ok, commit } = setup(t);
  commit(work, "p.png", `${KEY}\n`);
  ok(work, "rm", "-q", "a.txt");
  ok(work, "commit", "-q", "-m", "drop");
  ok(work, "tag", "-a", "v1", "-m", "v1");
  ok(work, "push", "-q", "origin", "lane", "v1");
});

test("a test file the repository already allows can be changed again, and only that file and rule pass", (t) => {
  const { work, git, ok, commit } = setup(t);
  commit(work, "scripts/audit/secret-literal-allowlist.json", JSON.stringify([{ file: "lib/a.test.mjs", rule: "token-prefix", reason: "made-up test value" }]));
  commit(work, "lib/a.test.mjs", `const k = "${KEY}";\n`);
  ok(work, "push", "-q", "origin", "lane");
  commit(work, "lib/a.test.mjs", `const k = "${KEY}";\nconst other = "${KEY}"; // second example\n`);
  ok(work, "push", "-q", "origin", "lane");
  commit(work, "lib/b.test.mjs", `const k = "${KEY}";\n`);
  assertBlocked(git(work, "push", "origin", "lane"), "lib/b.test.mjs", 1);
});

test("an environment file is refused by its name, an example file passes", (t) => {
  const { work, git, ok, commit } = setup(t);
  commit(work, ".env.example", "DB_PASSWORD=\n");
  commit(work, "config/app.env.template", "DB_PASSWORD=\n");
  ok(work, "push", "-q", "origin", "lane");
  const names = [".env", ".env.local", "web/.env.production", "ops.env"];
  // one commit each on the same branch, so one refused push names all four; the word has no digit on purpose
  for (const name of names) commit(work, name, "DB_PASSWORD=onlyletters\n");
  const r = git(work, "push", "origin", "lane");
  assert.notEqual(r.status, 0);
  for (const name of names) assert.ok(r.stderr.includes(`${name}:1  rule env-file`), name);
  assert.ok(!r.stderr.includes("onlyletters"), "the value is never printed");
});

test("a tracked release config passes by its name, its content is still scanned", (t) => {
  const { work, git, ok, commit } = setup(t);
  const file = "scripts/deploy/release-config.health.env";
  // paths, references and public names under a secret-like name are not values
  commit(work, file, "RELEASE_SITE=health\nHEALTH_URL=https://example.invalid/\nSSH_KEY=~/.ssh/id_made_up\nAPI_TOKEN=$API_TOKEN\nINDEXNOW_KEY=abc123abc123\n");
  ok(work, "push", "-q", "origin", "lane");
  const made = "a1B2".repeat(4);
  // the second value has no digit: the general rules miss it, this file's own rule does not
  commit(work, file, `RELEASE_SITE=health\nDB_PASSWORD=${made}\nsmtp_pass="onlyletters"\n`);
  // the same name anywhere else, and a UTF-16 file under the allowed name, stay refused
  commit(work, "release-config.health.env", "RELEASE_SITE=health\n");
  commit(work, "scripts/deploy/release-config.mall.env", Buffer.from("RELEASE_SITE=mall\n", "utf16le"));
  const r = git(work, "push", "origin", "lane");
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(`${file}:2  rule env-literal`), r.stderr);
  assert.ok(r.stderr.includes(`${file}:3  rule env-literal`), r.stderr);
  assert.ok(!r.stderr.includes("onlyletters"), "the value is never printed");
  assert.ok(r.stderr.includes("  release-config.health.env:1  rule env-file"), r.stderr);
  assert.ok(r.stderr.includes("release-config.mall.env:1  rule env-file"), r.stderr);
  assert.ok(!r.stderr.includes(made), "the value is never printed");
});

test("the installer leaves a hook it did not write alone", (t) => {
  const { work } = setup(t);
  writeFileSync(path.join(work, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 0\n");
  const r = spawnSync(process.execPath, [INSTALLER, work], { encoding: "utf8", env: ENV });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Nothing written/);
});

test("the key shapes of the three projects are caught, names and public values are not", () => {
  const v = "a1B2c3D4e5".repeat(4);
  const caught = [
    `-----BEGIN ${"PRIVATE"} KEY-----`,
    `AIza${v.slice(0, 35)}`,
    `github_pat_${v}${v}`,
    `sk-ant-${v}`,
    `xai-${v}`,
    `apify_api_${v}`,
    `sk_live_${v}`,
    `123456789:AA${v.slice(0, 33)}`,
    `mysql://root:${v.slice(0, 12)}@db.invalid/x`,
    `ftp://user:${v.slice(0, 12)}@host.invalid`,
  ];
  for (const line of caught) assert.ok(scanText(line).length > 0, line.slice(0, 8));
  for (const line of [`DB_PASSWORD=${v}`, `  API_TOKEN: ${v}`, `export X_SECRET="${v}"`, `  "OPS_KEY": "${v}",`, `$env:MY_TOKEN = '${v}'`]) {
    assert.equal(scanEnvText(line).length, 1, line.slice(0, 10));
  }
  const fine = [
    "const k = process.env.API_KEY;",
    "  API_TOKEN: ${{ secrets.API_TOKEN }}",
    "DB_PASSWORD=$DB_PASSWORD",
    "MALL_GEMINI_API_KEY",
    "MALL_GEMINI_API_KEY=",
    `INDEXNOW_KEY=${v}`,
    "RSS_SYNC_SECRET: build-placeholder-1234",
    "SSH_PRIVATE_KEY=~/.ssh/id_ed25519",
    "commit 0123456789abcdef0123456789abcdef01234567",
    `  "integrity": "sha512-${v}${v}==",`,
    "ca-pub-1234567890123456",
    "mysql://user:password@localhost/db",
    "mysql://user:${DB_PASSWORD}@localhost/db",
  ];
  for (const line of fine) assert.deepEqual([...scanText(line), ...scanEnvText(line)], [], line.slice(0, 40));
});
