import test from "node:test";
import assert from "node:assert/strict";
import { look, mainSteps, unexplained } from "../scripts/ops/main-look.mjs";

const c = (oid, parent, committer = "noreply@github.com") => ({
  oid,
  committedDate: "2026-12-26T00:00:00Z",
  messageHeadline: oid,
  committer: { email: committer },
  parents: { nodes: parent ? [{ oid: parent }] : [] },
});
const page = (nodes) => ({ pageInfo: { hasNextPage: false }, nodes });

test("merge results of pull requests are explained; a direct commit is not; branch commits are not walked", () => {
  const steps = mainSteps("m3", [c("m3", "d2"), c("d2", "m1", "someone@example.invalid"), c("m1", "gone"), c("side", "m1")]);
  assert.deepEqual(steps.map((x) => x.oid), ["m3", "d2", "m1"]);
  assert.deepEqual(unexplained(steps, new Set(["m3", "m1"])).map((x) => x.sha), ["d2"]);
});

test("a merge result committed by a person (pushed by hand) is listed too", () => {
  assert.deepEqual(unexplained([c("a", null, "me@example.invalid")], new Set(["a"])).map((x) => x.sha), ["a"]);
});

const gh = ({ status = "ahead", merged = ["new"], failures = 0 } = {}) => {
  let failed = 0;
  return (args) => {
    if (args[1] !== "graphql") return JSON.stringify({ status });
    if (failed++ < failures) throw new Error("unexpected end of JSON input");
    const data = args[3].includes("pullRequests(")
      ? { pullRequests: page(merged.map((oid) => ({ updatedAt: "2026-12-26T00:00:00Z", mergeCommit: { oid } }))) }
      : { ref: { target: { oid: "new", history: page([c("new", "x")]) } } };
    return JSON.stringify({ data: { repository: data } });
  };
};
const ask = { repo: "o/r", since: "2026-12-20T00:00:00Z", lastTip: "old" };

test("a tip that is no longer part of main is reported as rewritten, a normal step forward is not", () => {
  assert.equal(look(ask, gh()).rewritten, false);
  assert.equal(look(ask, gh({ status: "diverged" })).rewritten, true);
  assert.equal(look(ask, gh({ status: "behind" })).rewritten, true);
  assert.deepEqual(look(ask, gh({ merged: [] })).direct.map((x) => x.sha), ["new"]);
});

test("one dropped answer is asked again; an unreadable main is an error, not an empty result", () => {
  assert.deepEqual(look(ask, gh({ failures: 1 })).direct, []);
  assert.throws(() => look(ask, gh({ failures: 2 })));
  assert.throws(() => look(ask, () => JSON.stringify({ data: { repository: null } })), /could not be read/);
});

test("a tip dated before the window is something to read, unless the last look already saw it", () => {
  const quiet = (args) => {
    if (args[1] !== "graphql") return JSON.stringify({ status: "ahead" });
    const data = args[3].includes("pullRequests(") ? { pullRequests: page([]) } : { ref: { target: { oid: "old-dated", history: page([]) } } };
    return JSON.stringify({ data: { repository: data } });
  };
  assert.equal(look(ask, quiet).unjudged, true);
  assert.equal(look({ ...ask, lastTip: "old-dated" }, quiet).unjudged, false);
});
