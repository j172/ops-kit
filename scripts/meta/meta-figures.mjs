#!/usr/bin/env node
// Read-only check of stored Meta tokens: per token the permission names with yes/no, and one figure call for one own post on
// Facebook, Instagram and Threads. GET only, nothing written, no restart. Never prints a token, an id, a figure or a request address.
//   node scripts/meta/meta-figures.mjs --file <settings file> --prefix NAME_      (tokens saved by meta-setup.ps1)
// A site that keeps its tokens elsewhere imports checkFigures.
// Meta documentation checked 2026-12-27 (Context7): developers.facebook.com/docs/graph-api/reference/v27.0/insights (post_media_view),
// /documentation/instagram-platform/reference/instagram-media/insights , /documentation/threads/insights
import fs from "node:fs";
import https from "node:https";
import { pathToFileURL } from "node:url";

export const PAGE_RIGHTS = ["pages_show_list", "pages_manage_posts", "pages_read_engagement", "instagram_basic", "instagram_content_publish", "read_insights", "instagram_manage_insights", "pages_read_user_content", "instagram_manage_comments", "instagram_manage_contents"];
export const THREADS_RIGHTS = ["threads_basic", "threads_content_publish", "threads_manage_insights", "threads_delete", "threads_read_replies", "threads_manage_replies"];
const THREADS_BASE = "https://graph.threads.net/v1.0";
export const GRAPH_BASE = "https://graph.facebook.com/v27.0";

export const httpsGet = (url, init = {}) =>
  new Promise((resolve, reject) => {
    const req = https.request(url, { method: "GET", headers: init.headers, timeout: 20000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(text) }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });

/** Meta's error as numbers only, with what the number usually means. */
const why = (status, error) => {
  const code = Number(error?.code);
  if (!Number.isFinite(code)) return `HTTP ${status}`;
  const sub = Number(error?.error_subcode);
  const meaning = code === 190 ? "the token is dead" : code === 100 ? "our request or metric name is wrong" : code === 10 || (code >= 200 && code <= 299) ? "a permission is missing" : "";
  return `Meta code ${code}${Number.isFinite(sub) ? ` subcode ${sub}` : ""}${meaning ? ` (${meaning})` : ""}`;
};

const get = async (fetchImpl, url, token) => {
  let res;
  try { res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, "user-agent": "data-research-bot/1.0" } }); } catch { return { err: "network error" }; }
  let body = null;
  try { body = await res.json(); } catch { /* not json: the status alone is reported */ }
  return res.ok ? { body } : { err: why(res.status, body?.error) };
};

const rights = async (fetchImpl, url, token, wanted) => {
  const r = await get(fetchImpl, url, token);
  const scopes = r.body?.data?.scopes;
  if (!Array.isArray(scopes)) return [`  permissions: not readable (${r.err ?? "no list in the answer"})`];
  return wanted.map((w) => `  ${w}: ${scopes.includes(w) ? "yes" : "no"}`);
};

const figure = async (fetchImpl, listUrl, insightsUrl, token) => {
  const list = await get(fetchImpl, listUrl, token);
  if (list.err) return `  figures: failed listing own posts, ${list.err}`;
  const id = String(list.body?.data?.[0]?.id ?? "");
  if (!id) return "  figures: no post yet, nothing to try";
  if (!/^[\d_]+$/.test(id)) return "  figures: the post list has an unexpected shape";
  const r = await get(fetchImpl, insightsUrl(id), token);
  if (r.err) return `  figures: failed, ${r.err}`;
  return r.body?.data?.length ? "  figures: ok" : "  figures: ok, but Meta returned no figure for this post yet";
};

/** Pure core (fetch injected): the lines to print. */
export const checkFigures = async ({ fetchImpl, base = GRAPH_BASE, pageToken, pageId, igId, threadsToken }) => {
  const out = [];
  const own = (t) => encodeURIComponent(t);
  if (!pageToken) out.push("Facebook and Instagram: no Page token stored");
  else {
    out.push("Facebook Page token", ...(await rights(fetchImpl, `${base}/debug_token?input_token=${own(pageToken)}`, pageToken, PAGE_RIGHTS)));
    out.push("Facebook, one own post:", /^\d+$/.test(pageId ?? "") ? await figure(fetchImpl, `${base}/${pageId}/published_posts?limit=1&fields=id`, (id) => `${base}/${id}/insights?metric=post_media_view`, pageToken) : "  figures: the Page id is missing in the settings");
    out.push("Instagram, one own post:", /^\d+$/.test(igId ?? "") ? await figure(fetchImpl, `${base}/${igId}/media?limit=1&fields=id`, (id) => `${base}/${id}/insights?metric=reach`, pageToken) : "  figures: the Instagram id is missing in the settings");
  }
  if (!threadsToken) out.push("Threads: no token stored");
  else {
    out.push("Threads token", ...(await rights(fetchImpl, `${THREADS_BASE}/debug_token?input_token=${own(threadsToken)}&access_token=${own(threadsToken)}`, threadsToken, THREADS_RIGHTS)));
    out.push("Threads, one own post:", await figure(fetchImpl, `${THREADS_BASE}/me/threads?limit=1&fields=id`, (id) => `${THREADS_BASE}/${id}/insights?metric=views`, threadsToken));
  }
  return out;
};

/** NAME=value lines of a settings file into the three tokens and ids of one prefix. */
export const fromFile = (text, prefix) => {
  const read = (name) => new RegExp(`^${prefix}${name}=(.*)$`, "m").exec(String(text).replace(/\r/g, ""))?.[1]?.trim() ?? "";
  return { pageToken: read("META_PAGE_ACCESS_TOKEN"), pageId: read("META_PAGE_ID"), igId: read("IG_USER_ID"), threadsToken: read("THREADS_ACCESS_TOKEN") };
};

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ""; };
  const file = arg("--file");
  const prefix = arg("--prefix");
  if (!file || !/^[A-Z][A-Z0-9_]*_$/.test(prefix ?? "") || !fs.existsSync(file)) {
    console.error("usage: meta-figures.mjs --file <settings file> --prefix NAME_   (the file must exist)");
    process.exit(2);
  }
  checkFigures({ fetchImpl: httpsGet, ...fromFile(fs.readFileSync(file, "utf8"), prefix) }).then((lines) => console.log(lines.join("\n")));
}
