// One Meta setup tool for every site in the table file (here: the example, invented values). Dry runs only: fake values, no network, temp folder.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tool = fileURLToPath(new URL("../scripts/meta/meta-setup.ps1", import.meta.url));
const sites = fileURLToPath(new URL("../scripts/meta/meta-sites.example.json", import.meta.url));
const noPwsh = spawnSync("pwsh", ["-v"]).status !== 0 && "pwsh is not installed";
const run = (dir, args) => spawnSync("pwsh", ["-NoProfile", "-File", tool, "-DryRun", "-Sites", sites, ...args], { encoding: "utf8", env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir } });
const inTemp = (body) => {
  const dir = mkdtempSync(path.join(tmpdir(), "meta-sites-"));
  try { body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const both = (dir, args) => {
  const a = run(dir, [...args, "-Only", "Page"]);
  const b = run(dir, [...args, "-Only", "Threads"]);
  return { status: a.status || b.status, stdout: a.stdout + b.stdout, stderr: a.stderr + b.stderr };
};
const read = (...parts) => readFileSync(path.join(...parts), "utf8");

test("a plain site: its names and file shape", { skip: noPwsh }, () => inTemp((dir) => {
  const r = both(dir, ["-Site", "shop"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(read(dir, "shop-meta-dryrun", "meta.env"), /^SHOP_META_PAGE_ID=100000000000001\nSHOP_META_PAGE_ACCESS_TOKEN=\S+\nSHOP_IG_USER_ID=17840000000000001\n$/);
  assert.match(read(dir, "shop-meta-dryrun", "meta-threads.env"), /^SHOP_THREADS_APP_SECRET=\S+\nSHOP_THREADS_ACCESS_TOKEN=\S+\nSHOP_THREADS_USER_ID=\d+\nSHOP_THREADS_TOKEN_ISSUED_AT=\S+\nSHOP_THREADS_TOKEN_EXPIRES_AT=\S+\n$/);
}));

test("a site that keeps the app number: both parts save their own names, the typed app number and the data access date; no value is printed", { skip: noPwsh }, () => inTemp((dir) => {
  const r = both(dir, ["-Site", "news"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(read(dir, "news-meta-dryrun", "meta.env"), /^NEWS_META_PAGE_ID=100000000000002\nNEWS_META_PAGE_ACCESS_TOKEN=\S+\nNEWS_IG_USER_ID=17840000000000001\nNEWS_META_APP_ID=1000000000\nNEWS_META_DATA_ACCESS_EXPIRES_AT=2027-03-25\n$/);
  assert.match(read(dir, "news-meta-dryrun", "meta-threads.env"), /^NEWS_THREADS_APP_SECRET=\S+\nNEWS_THREADS_ACCESS_TOKEN=\S+\n/);
  assert.match(r.stdout, /copy the values/);
  assert.match(r.stdout, /Win\+V/);
  assert.doesNotMatch(r.stdout, /p{30}|t{40}|fake(app|user|threads)/);
}));

test("a shared file: one file under its prefix, other lines kept, the old file copied first", { skip: noPwsh }, () => inTemp((dir) => {
  const folder = path.join(dir, "diary-meta-dryrun");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "diary.env"), "OTHER_LINE=keep\nDIARY_META_PAGE_ID=1\n");
  const r = both(dir, ["-Site", "diary"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    read(folder, "diary.env").replace(/(TOKEN)=(p|t){30,}/g, "$1=x").replace(/(_AT)=\d{4}-\d\d-\d\dT[\d:]+Z/g, "$1=d"),
    "OTHER_LINE=keep\nDIARY_META_PAGE_ID=100000000000001\nDIARY_META_PAGE_ACCESS_TOKEN=x\nDIARY_IG_USER_ID=17840000000000001\nDIARY_THREADS_ACCESS_TOKEN=x\nDIARY_THREADS_USER_ID=26000000000000001\nDIARY_THREADS_TOKEN_ISSUED_AT=d\nDIARY_THREADS_TOKEN_EXPIRES_AT=d\n",
  );
  assert.ok(readdirSync(folder).some((f) => f.startsWith("diary.env.bak-")));
}));

test("useful permissions are only named; a never-ticked one is warned about; neither refuses", { skip: noPwsh }, () => inTemp((dir) => {
  const without = both(dir, ["-Site", "news", "-Fault", "nouseful"]);
  assert.equal(without.status, 0, without.stderr);
  for (const w of ["read_insights", "instagram_manage_insights", "threads_manage_insights", "threads_delete"]) assert.match(without.stdout, new RegExp(`${w} : 沒有`));
  const extra = both(dir, ["-Site", "news", "-Fault", "never"]);
  assert.equal(extra.status, 0, extra.stderr);
  assert.match(extra.stdout, /read_insights : 有/);
  assert.match(extra.stdout, /多勾了 ads_management/);
}));

test("Meta's two numbers are shown at a refusal, never its message; an already long token is said plainly", { skip: noPwsh }, () => inTemp((dir) => {
  const bad = run(dir, ["-Site", "diary", "-Only", "Page", "-Fault", "http400"]);
  const text = (bad.stdout + bad.stderr).replace(/\u001b\[[0-9;]*m/g, "").replace(/\r?\n\s*\|\s*/g, "");
  assert.notEqual(bad.status, 0);
  assert.match(text, /HTTP 400，Meta code 101 subcode 33/);
  assert.doesNotMatch(text, /fakesecretwords/);
  const long = run(dir, ["-Site", "news", "-Only", "Threads", "-Fault", "long"]);
  assert.equal(long.status, 0, long.stderr);
  assert.match(long.stdout, /已經是長效權杖/);
  assert.doesNotMatch(long.stdout, /交換被拒絕|fakethreads/);
}));

test("every refusal saves nothing, per site", { skip: noPwsh }, () => {
  const cases = [
    ["news", "Page", "app", /別的 app/], ["news", "Page", "user", /Page token/], ["news", "Page", "expires", /有到期日/], ["news", "Page", "page", /examplepage/],
    ["shop", "Page", "scope", /instagram_content_publish/], ["diary", "Page", "scope", /instagram_manage_contents/], ["diary", "Page", "ig", /@examplediary/],
    ["diary", "Threads", "account", /@examplediary/], ["diary", "Threads", "scope", /threads_content_publish/], ["news", "Threads", "account", /@examplenews/],
    ["news", "Threads", "short", /長效/], ["nosite", "Page", "app", /diary, news, shop/],
  ];
  for (const [site, only, fault, why] of cases) inTemp((dir) => {
    const r = run(dir, ["-Site", site, "-Only", only, "-Fault", fault]);
    assert.notEqual(r.status, 0, `${site} ${fault}`);
    // PowerShell wraps and colours a long error message: compare the words only.
    assert.match((r.stdout + r.stderr).replace(/\u001b\[[0-9;]*m/g, "").replace(/\r?\n\s*\|\s*/g, ""), why, `${site} ${fault}`);
    assert.equal(existsSync(path.join(dir, `${site}-meta-dryrun`)), false, `${site} ${fault} wrote a file`);
  });
});

test("without a table nothing runs", { skip: noPwsh }, () => inTemp((dir) => {
  const r = spawnSync("pwsh", ["-NoProfile", "-File", tool, "-DryRun", "-Site", "shop", "-Only", "Page"], { encoding: "utf8", env: { ...process.env, META_SITES: "", TMP: dir, TEMP: dir, TMPDIR: dir } });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /META_SITES/);
}));

test("a relative secrets folder is refused before anything is asked", { skip: noPwsh }, () => inTemp((dir) => {
  const table = JSON.parse(readFileSync(sites, "utf8"));
  table.shop.secretsDir = "secrets/shop";
  const file = path.join(dir, "t.json");
  writeFileSync(file, JSON.stringify(table));
  // Not a dry run: the folder check must stop it before any question or clipboard read.
  const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", tool, "-Sites", file, "-Site", "shop", "-Only", "Page"], { encoding: "utf8", cwd: dir });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /secretsDir/);
  assert.equal(existsSync(path.join(dir, "secrets")), false);
}));

const words = (r) => (r.stdout + r.stderr).replace(/\u001b\[[0-9;]*m/g, "").replace(/\r?\n\s*\|\s*/g, "");

test("the boxes stand one per line, by name, before the first secret is asked for", { skip: noPwsh }, () => inTemp((dir) => {
  for (const [only, first] of [["Page", "instagram_basic"], ["Threads", "threads_basic"]]) {
    const { stdout } = run(dir, ["-Site", "shop", "-Only", only]);
    assert.ok(stdout.indexOf(`[ ] ${first}`) > 0 && stdout.indexOf(`[ ] ${first}`) < stdout.indexOf("App Secret"), only);
    const boxes = [...stdout.matchAll(/\[ \] (\S+?)（/g)].map((m) => m[1]);
    assert.deepEqual(boxes, [...boxes].sort(), only);
  }
}));

test("a token that could not be exchanged: its app and account are named before the secret", { skip: noPwsh }, () => inTemp((dir) => {
  const r = run(dir, ["-Site", "news", "-Only", "Threads", "-Fault", "short"]);
  assert.notEqual(r.status, 0);
  assert.ok(words(r).indexOf("Fake app；帳號：@examplenews") >= 0);
  assert.ok(words(r).indexOf("Fake app") < words(r).indexOf("App Secret 貼錯"));
}));

test("a refusal names its part and says the saved other part stays; a table without accounts is refused", { skip: noPwsh }, () => inTemp((dir) => {
  const alone = run(dir, ["-Site", "news", "-Only", "Threads", "-Fault", "account"]);
  assert.match(words(alone), /沒有存的是 Threads 這一段/);
  assert.doesNotMatch(words(alone), /之前已經存好/);
  assert.equal(run(dir, ["-Site", "news", "-Only", "Page"]).status, 0);
  const second = run(dir, ["-Site", "news", "-Only", "Threads", "-Fault", "account"]);
  assert.match(words(second), /Page 那一段之前已經存好/);
  const table = JSON.parse(readFileSync(sites, "utf8"));
  table.shop.ig = "";
  table.shop.threads = "";
  const file = path.join(dir, "t.json");
  writeFileSync(file, JSON.stringify(table));
  for (const [only, field] of [["Page", "ig"], ["Threads", "threads"]]) {
    const r = spawnSync("pwsh", ["-NoProfile", "-File", tool, "-DryRun", "-Sites", file, "-Site", "shop", "-Only", only], { encoding: "utf8", env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir } });
    assert.notEqual(r.status, 0, only);
    assert.match(words(r), new RegExp(`設定表沒有 shop 的 ${field}`));
  }
}));
