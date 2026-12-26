// The daily password scan never reports a repository it could not fetch as clean.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/ops/daily-secret-scan.mjs", import.meta.url));

/** Runs the script on a fresh folder `name` whose origin is `url`, with its state in a temporary home. */
const scan = (t, name, url, env = {}, flags = [], killAfter = 0) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const dir = path.join(root, name);
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", url ?? path.join(root, "gone.git")]);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...flags, dir], { env: { ...process.env, HOME: root, USERPROFILE: root, SECRET_SCAN_NO_BOX: "1", SECRET_SCAN_REPORT: "", NO_PROXY: "127.0.0.1", ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    // the whole tree, as the task scheduler ends it
    if (killAfter)
      setTimeout(() => {
        // spawnSync does not throw: taskkill answers 128 when a grandchild is gone before its turn, though the tree is ended
        if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
        else child.kill("SIGKILL");
      }, killAfter);
    child.on("close", (code) => resolve({ code, out, root }));
  });
};

test("a fetch that fails: NOT scanned by name, exit 2, never '0 find(s)'", async (t) => {
  const r = await scan(t, "mall", null);
  assert.match(r.out, /^mall: NOT scanned \(fetch failed, git exit \d+, also on the retry\)$/m);
  assert.doesNotMatch(r.out, /0 find/);
  assert.equal(r.code, 2);
});

test("a fetch that hangs is ended with its own children, tried once more, then NOT scanned", async (t) => {
  let connections = 0;
  const open = new Set();
  const server = net.createServer((socket) => {
    connections++;
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const s of open) s.destroy();
    server.close();
  });
  const started = Date.now();
  const r = await scan(t, "mall", `http://127.0.0.1:${server.address().port}/x.git`, { SECRET_SCAN_REPO_MINUTES: "0.5" });
  assert.match(r.out, /^mall: NOT scanned \(fetch ran past 15 s, also on the retry\)$/m);
  assert.doesNotMatch(r.out, /0 find/);
  assert.equal(connections, 2);
  assert.ok(Date.now() - started < 120_000);
  // the helper that held the connection is gone with its git
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(open.size, 0);
});

test("the alert names it", async () => {
  const { alertText } = await import("../scripts/ops/daily-secret-scan.mjs");
  assert.equal(alertText({ found: 0, failed: 0, missed: false, notScanned: ["mall"] }), "NOT scanned: mall");
});

test("git and the credential manager may not ask for a sign-in", () => {
  const source = readFileSync(SCRIPT, "utf8");
  for (const setting of ['GIT_TERMINAL_PROMPT: "0"', 'GCM_INTERACTIVE: "never"']) assert.ok(source.includes(setting), setting);
});

test("the scheduled run leaves counts per repository, and a run that was stopped says so by itself", async (t) => {
  const bad = await scan(t, "mall", null, {}, ["--task"]);
  const report = readFileSync(path.join(bad.root, ".ops-kit", "secret-scan-report.txt"), "utf8");
  assert.match(report, /^Password scan started \S+: NOT complete\nmall: NOT scanned \(fetch failed/);

  // stopped half way: the server never answers and the script is ended from outside
  const server = net.createServer((socket) => socket.on("error", () => {}));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const killed = await scan(t, "mall", `http://127.0.0.1:${server.address().port}/x.git`, { SECRET_SCAN_REPO_MINUTES: "0.5" }, ["--task"], 8000);
  assert.match(readFileSync(path.join(killed.root, ".ops-kit", "secret-scan-report.txt"), "utf8"), /NOT finished[^\n]*\nmall: NOT scanned\n/);
});

test("a report that cannot be written does not end the scan; the log and the alert say it", async (t) => {
  const r = await scan(t, "mall", null, { SECRET_SCAN_REPORT: path.join(os.tmpdir(), "no-such-folder-secret-scan", "x", "report.txt") }, ["--task"]);
  const log = readFileSync(path.join(r.root, ".ops-kit", "secret-scan.log"), "utf8");
  assert.equal(log.match(/the report could not be written \(ENOENT\)/g).length, 1);
  assert.match(log, /^mall: NOT scanned \(fetch failed/m); // the scan itself went on
  assert.match(readFileSync(path.join(r.root, ".ops-kit", "secret-scan-ALERT.txt"), "utf8"), /NOT scanned: mall; the report file could not be written/);
  assert.equal(r.code, 2);
});
