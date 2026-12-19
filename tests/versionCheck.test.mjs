import test from "node:test";
import assert from "node:assert/strict";
import { compareVersions, nodeTypesMajorProblem, formatTable } from "../scripts/ops/version-check.mjs";

const repo = (deps, locked, dev = {}) => ({
  pkg: { dependencies: deps, devDependencies: dev },
  lock: { packages: Object.fromEntries(Object.entries(locked).map(([k, v]) => [`node_modules/${k}`, { version: v }])) },
});
const expected = { next: "16.4.6", mysql2: "3.24.4", sharp: "0.35.5" };

test("matching trio: no drift", () => {
  const r = { a: repo({ next: "16.4.6", mysql2: "3.24.4" }, { next: "16.4.6", mysql2: "3.24.4" }), b: repo({ next: "16.4.6", sharp: "0.35.5" }, { next: "16.4.6", sharp: "0.35.5" }) };
  const out = compareVersions(r, expected);
  assert.equal(out.drift, false);
  assert.match(formatTable(out, ["a", "b"]), /ok/);
});

test("a range, a different version and a lock mismatch are each reported", () => {
  const r = {
    a: repo({ next: "^16.4.6", mysql2: "3.11.0" }, { next: "16.4.6", mysql2: "3.11.0" }),
    b: repo({ next: "16.4.6" }, { next: "16.4.5" }),
  };
  const out = compareVersions(r, expected);
  assert.equal(out.drift, true);
  const text = out.rows.flatMap((x) => x.problems).join("\n");
  assert.match(text, /a: declared as a range \(\^16\.4\.6\)/);
  assert.match(text, /a: declared 3\.11\.0, expected 3\.24\.4/);
  assert.match(text, /b: locked 16\.4\.5, expected 16\.4\.6/);
  assert.match(text, /versions differ between repos/);
});

test("a package a repo does not use is skipped, a package missing from the lockfile is flagged", () => {
  const r = { a: repo({ next: "16.4.6" }, {}) };
  const out = compareVersions(r, { next: "16.4.6", sharp: "0.35.5" });
  assert.match(out.rows[0].problems.join(), /not in the lockfile/);
  assert.deepEqual(out.rows[1].problems, []);
});

test("@types/node must be the host runtime major", () => {
  const r = { a: repo({}, {}, { "@types/node": "22.20.8" }), b: repo({}, {}, { "@types/node": "^26.6.2" }) };
  assert.deepEqual(nodeTypesMajorProblem(r, 22), ["b: @types/node ^26.6.2 is not the 22.x line of the host runtime"]);
});
