#!/usr/bin/env node
/**
 * Read-only look (Q2803): did anything reach main without a merged pull request? GitHub does not enforce it for these
 * repositories, and sessions in the cloud have no push hook. Uses the existing `gh` login; no token of its own.
 *
 *   node scripts/ops/main-look.mjs --repo <owner/name> [--repo ...] [--days 7]
 *
 * Exit 0 nothing found, 1 something to read, 2 the look itself failed (never to be read as "nothing found").
 * A step on main (first parents only) is explained when it is the merge result of a merged pull request into main AND was
 * committed by GitHub itself. A rebase merge keeps the author's committer and is therefore listed too.
 * History rewritten or cut back is seen by comparing with the tip of the last run, kept in ~/.ops-kit/main-look.json.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const WEB_FLOW = "noreply@github.com";
const HISTORY = `query($owner:String!,$name:String!,$since:GitTimestamp!,$cursor:String){repository(owner:$owner,name:$name){ref(qualifiedName:"refs/heads/main"){target{... on Commit{oid history(since:$since,first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{oid committedDate messageHeadline committer{email}parents(first:1){nodes{oid}}}}}}}}}`;
const MERGED = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){pullRequests(states:MERGED,baseRefName:"main",first:100,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor}nodes{updatedAt mergeCommit{oid}}}}}`;

/** The steps of main itself (first parents) inside the fetched window. */
export const mainSteps = (tip, commits) => {
  const byId = new Map(commits.map((c) => [c.oid, c]));
  const out = [];
  for (let c = byId.get(tip); c; c = byId.get(c.parents.nodes[0]?.oid)) out.push(c);
  return out;
};

/** The steps that no merged pull request explains. merged = the merge results of pull requests into main. */
export const unexplained = (steps, merged) =>
  steps
    .filter((c) => !merged.has(c.oid) || c.committer?.email !== WEB_FLOW)
    .map((c) => ({ sha: c.oid.slice(0, 8), date: c.committedDate, title: c.messageHeadline }));

export const look = ({ repo, since, lastTip }, gh) => {
  const [owner, name] = repo.split("/");
  const ask = (query, extra) => {
    const fields = ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
    for (const [key, value] of Object.entries(extra)) if (value) fields.push("-f", `${key}=${value}`);
    try {
      return JSON.parse(gh(fields)).data?.repository;
    } catch {
      // GitHub drops a slow answer now and then: once more, and a second failure is the result
      return JSON.parse(gh(fields)).data?.repository;
    }
  };

  const commits = [];
  let tip = null;
  let cursor = null;
  do {
    const target = ask(HISTORY, { since, cursor })?.ref?.target;
    if (!target) throw new Error("main could not be read");
    tip = target.oid;
    commits.push(...target.history.nodes);
    cursor = target.history.pageInfo.hasNextPage ? target.history.pageInfo.endCursor : null;
  } while (cursor);

  const steps = mainSteps(tip, commits);
  const merged = new Set();
  const open = new Set(steps.map((c) => c.oid));
  cursor = null;
  while (open.size > 0) {
    const page = ask(MERGED, { cursor })?.pullRequests;
    if (!page) throw new Error("merged pull requests could not be read");
    for (const p of page.nodes) {
      if (!p.mergeCommit) continue;
      merged.add(p.mergeCommit.oid);
      open.delete(p.mergeCommit.oid);
    }
    // a pull request merged inside the window was also updated inside it
    const older = page.nodes.length > 0 && page.nodes.at(-1).updatedAt < since;
    cursor = page.pageInfo.hasNextPage && !older ? page.pageInfo.endCursor : null;
    if (!cursor) break;
  }

  let rewritten = false;
  if (lastTip && lastTip !== tip) {
    let status = "diverged"; // an old tip GitHub no longer knows is a rewrite too
    try {
      status = JSON.parse(gh(["api", `repos/${repo}/compare/${lastTip}...${tip}`])).status;
    } catch (error) {
      if (!/HTTP 404/.test(String(error?.stderr ?? error?.message))) throw error;
    }
    rewritten = status !== "ahead" && status !== "identical";
  }
  // The history is asked by commit date: a tip with an older date is missing from it and nothing above would be judged.
  const unjudged = steps.length === 0 && tip !== lastTip;
  return { tip, rewritten, unjudged, direct: unexplained(steps, merged) };
};

const args = (argv) => {
  const repos = [];
  let days = 7;
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === "--repo" && /^[\w.-]+\/[\w.-]+$/.test(argv[i + 1] ?? "")) repos.push(argv[i + 1]);
    else if (argv[i] === "--days" && Number(argv[i + 1]) > 0) days = Number(argv[i + 1]);
    else throw new Error("usage: main-look.mjs --repo <owner/name> [--repo ...] [--days 7]");
  }
  if (repos.length === 0) throw new Error("usage: main-look.mjs --repo <owner/name> [--repo ...] [--days 7]");
  return { repos, days };
};

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const gh = (a) => execFileSync("gh", a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  let exit = 0;
  try {
    const { repos, days } = args(process.argv.slice(2));
    const stateFile = path.join(homedir(), ".ops-kit", "main-look.json");
    let state = {};
    try {
      state = JSON.parse(readFileSync(stateFile, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    for (const repo of repos) {
      try {
        const r = look({ repo, since, lastTip: state[repo] }, gh);
        if (r.rewritten) console.log(`${repo}: MAIN WAS REWRITTEN OR CUT BACK since the last look (it was at ${state[repo].slice(0, 8)}).`);
        if (r.unjudged) console.log(`${repo}: THE TIP OF MAIN ${r.tip.slice(0, 8)} is dated before these ${days} days and was not seen at the last look: read it.`);
        for (const c of r.direct) console.log(`${repo}: NO MERGED PULL REQUEST ${c.sha} ${c.date} ${c.title}`);
        if (r.rewritten || r.unjudged || r.direct.length) exit = Math.max(exit, 1);
        else console.log(`${repo}: ok (${days} days, main at ${r.tip.slice(0, 8)})`);
        state[repo] = r.tip;
      } catch (error) {
        exit = 2;
        console.error(`${repo}: LOOK FAILED (${String(error?.stderr || error?.message).split("\n")[0]})`);
      }
    }
    mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  } catch (error) {
    exit = 2;
    console.error(`main-look: ${error?.message?.split("\n")[0] ?? "error"}`);
  }
  process.exit(exit);
}
