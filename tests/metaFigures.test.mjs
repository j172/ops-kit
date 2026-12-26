// The read-only token check: fakes only, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { checkFigures, fromFile } from "../scripts/meta/meta-figures.mjs";

const PAGE = "p".repeat(30);
const THREADS = "t".repeat(30);
const answer = (body, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });
const fake = (routes, seen = []) => async (url, init) => {
  seen.push({ url, init });
  const hit = routes.find(([part]) => url.includes(part));
  return hit ? hit[1] : answer({ data: [] });
};
const run = (fetchImpl) => checkFigures({ fetchImpl, pageToken: PAGE, pageId: "100", igId: "200", threadsToken: THREADS });

test("yes/no per permission, one figure call per platform, GET only, no value, id or figure printed", async () => {
  const seen = [];
  const lines = await run(fake([
    ["threads.net/v1.0/debug_token", answer({ data: { scopes: ["threads_basic"] } })],
    ["/debug_token", answer({ data: { scopes: ["read_insights", "pages_show_list"] } })],
    ["/100/published_posts", answer({ data: [{ id: "100_555" }] })],
    ["/100_555/insights?metric=post_media_view", answer({ data: [{ values: [{ value: 98765 }] }] })],
    ["/200/media", answer({ data: [{ id: "777" }] })],
    ["/777/insights?metric=reach", answer({ error: { code: 10, error_subcode: 2108006, message: "secret words" } }, false)],
    ["/me/threads", answer({ data: [] })],
  ], seen));
  const text = lines.join("\n");
  assert.match(text, /read_insights: yes/);
  assert.match(text, /instagram_manage_insights: no/);
  assert.match(text, /threads_manage_insights: no/);
  assert.match(text, /Facebook, one own post:\n {2}figures: ok\n/);
  assert.match(text, /Instagram, one own post:\n {2}figures: failed, Meta code 10 subcode 2108006 \(a permission is missing\)/);
  assert.match(text, /Threads, one own post:\n {2}figures: no post yet/);
  assert.doesNotMatch(text, /p{30}|t{30}|98765|100_555|777|secret words|https?:/);
  assert.ok(seen.every((c) => !c.init.method && c.init.headers["user-agent"] === "data-research-bot/1.0"));
});

test("a dead token and a network error are said plainly; a missing token is not tried", async () => {
  const dead = (await run(fake([["graph", answer({ error: { code: 190 } }, false)]]))).join("\n");
  assert.match(dead, /Meta code 190 \(the token is dead\)/);
  const down = (await run(async () => { throw new Error(`boom ${PAGE}`); })).join("\n");
  assert.match(down, /network error/);
  assert.doesNotMatch(down, /boom/);
  assert.deepEqual(await checkFigures({ fetchImpl: async () => assert.fail("called") }), ["Facebook and Instagram: no Page token stored", "Threads: no token stored"]);
});

test("the file reader takes one prefix", () => {
  const t = fromFile("NEWS_META_PAGE_ID=1\r\nNEWS_THREADS_ACCESS_TOKEN=abc\r\nSHOP_IG_USER_ID=9\r\n", "NEWS_");
  assert.deepEqual(t, { pageToken: "", pageId: "1", igId: "", threadsToken: "abc" });
});
