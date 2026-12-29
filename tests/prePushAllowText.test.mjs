import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { scanCommits } from "../scripts/hooks/pre-push-secret-scan.mjs";

// every made-up value is put together here, so that this file holds nothing the scan would stop
const address = (host, password = "made0up0pw") => ["mysql:/", `/user:${password}@${host}/db`].join("");

/** The findings for one committed file under one allow-list entry. */
const found = (t, lines, entry) => {
  const dir = mkdtempSync(path.join(tmpdir(), "allow-text-"));
  const back = process.cwd();
  t.after(() => {
    process.chdir(back);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync("a.test.mjs", `${lines.join("\n")}\n`);
  writeFileSync(".secret-scan-allowlist.json", JSON.stringify([{ file: "a.test.mjs", rule: "url-password", reason: "made-up value", ...entry }]));
  git("add", ".");
  git("commit", "-q", "-m", "x");
  const got = scanCommits([git("rev-parse", "HEAD").trim()]).map((f) => f.line);
  process.chdir(back);
  return got;
};

test("without text an entry covers the whole file, as before", (t) => {
  assert.deepEqual(found(t, [address("db.invalid"), address("db.example.net")], {}), []);
});

test("with text only the line that holds it is covered", (t) => {
  assert.deepEqual(found(t, [address("db.invalid"), address("db.example.net")], { text: "db.invalid" }), [2]);
});

test("a longer name that only contains the text is not covered", (t) => {
  assert.deepEqual(found(t, [address("db.invalid.example.net"), address("mydb.invalid")], { text: "db.invalid" }), [1, 2]);
});

test("a second address beside the allowed one refuses the line", (t) => {
  assert.deepEqual(found(t, [`${address("db.invalid")} ${address("db.example.net")}`], { text: "db.invalid" }), [1]);
});

test("the text elsewhere on the line does not cover a value that does not hold it", (t) => {
  const real = address("db.example.net");
  assert.deepEqual(found(t, [`${real} // db.invalid`, `"db.invalid"; ${real}`, `${real}/db.invalid`], { text: "db.invalid" }), [1, 2, 3]);
});

test("an assignment is covered only when its value holds the text", (t) => {
  const line = (value, tail = "") => `const ${["pass", "word"].join("")} = "${value}";${tail}`;
  const lines = [line("made-up-value-000000001"), line("other0value0abcdefghij", " // made-up-value-000000001")];
  assert.deepEqual(found(t, lines, { rule: "named-assignment", text: "made-up-value-000000001" }), [2]);
});

test("a text that is too short or not a string makes the entry count for nothing", (t) => {
  assert.deepEqual(found(t, [address("db.invalid")], { text: "db" }), [1]);
  assert.deepEqual(found(t, [address("db.invalid")], { text: null }), [1]);
});
