import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCell } from "./build.js";
import { runRecallEval } from "./evals.js";
import { SqliteStore } from "./store.js";

test("compile eval cannot pass from echoing the user's objective", () => {
  const store = new SqliteStore();
  try {
    const result = runRecallEval(store, { name: "echo", cases: [{ name: "missing", kind: "compile", task: "quartz write pipeline", expectContains: "quartz write pipeline", expectedIds: ["missing-gold"] }] });
    assert.equal(result.passed, false);
    assert.deepEqual(result.cases[0]!.details.missingIds, ["missing-gold"]);
  } finally { store.close(); }
});

test("compile and search evals enforce stable expected IDs, exclusions and abstention", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "quartz write pipeline", body: "Tested", confidence: 0.9 }, { key: "gold" }));
    const result = runRecallEval(store, { name: "ids", cases: [
      { name: "present", kind: "compile", task: "quartz pipeline", expectedIds: ["gold"], minResults: 1 },
      { name: "forbidden", kind: "compile", task: "quartz pipeline", forbiddenIds: ["gold"] },
      { name: "false abstention", kind: "compile", task: "quartz pipeline", maxResults: 0 },
      { name: "true abstention", kind: "compile", task: "zzqvxt", maxResults: 0 },
      { name: "search missing", kind: "search", query: "quartz", expectedIds: ["absent"] },
    ] });
    assert.deepEqual(result.cases.map(c => c.passed), [true, false, false, true, false]);
    assert.deepEqual(result.cases[1]!.details.forbiddenFound, ["gold"]);
  } finally { store.close(); }
});

test("compile eval uses the supplied time for stale evidence", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "obs", title: "quartz pipeline", body: "Evidence", confidence: 0.8, reverifyAfter: "2026-01-01T00:00:00Z" }, { key: "gold", now: "2025-01-01T00:00:00Z" }));
    const suite = { name: "time", cases: [{ name: "stale", kind: "compile" as const, task: "quartz pipeline", expectContains: "reverify_after:" }] };
    assert.equal(runRecallEval(store, suite, new Date("2025-02-01T00:00:00Z")).passed, false);
    assert.equal(runRecallEval(store, suite, new Date("2027-02-01T00:00:00Z")).passed, true);
  } finally { store.close(); }
});

test("eval reports ambiguous handle collisions and unresolved relationship targets without crashing", () => {
  const store = new SqliteStore();
  try {
    for (const key of ["abcd0001-0000-0000-0000-000000000000", "abcd0002-0000-0000-0000-000000000000"]) store.put(buildCell({ kind: "obs", title: key, body: "Evidence", confidence: 0.8 }, { key }));
    const c = buildCell({ kind: "obs", title: "legacy handle edge", body: "Evidence", confidence: 0.8, edges: [{ relation: "supports", target: "obs_abcd" }] }, { key: "legacy" });
    store.put(c);
    const result = runRecallEval(store, { name: "ambiguity", cases: [
      { name: "handles", kind: "invariant", invariant: "key-handle-consistency" },
      { name: "edges", kind: "invariant", invariant: "edge-targets-resolve" },
    ] });
    assert.deepEqual(result.cases.map(c => c.passed), [true, false]);
    assert.equal(result.cases[0]!.details.collisions, 2);
    assert.deepEqual(result.cases[1]!.details.ambiguousTargets, ["legacy supports obs_abcd"]);
  } finally { store.close(); }
});

test("an unexpected resolver failure cannot pass the prefix invariant as ambiguity", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "obs", title: "quartz pipeline", body: "Evidence", confidence: 0.8 }, { key: "aaaaaaaa-0000-0000-0000-000000000000" }));
    store.get = () => { throw new Error("injected storage failure"); };
    const result = runRecallEval(store, { name: "failure", cases: [{ name: "prefix", kind: "invariant", invariant: "prefix-resolution" }] });
    assert.equal(result.passed, false);
    assert.match(String(result.cases[0]!.details.error), /storage failure/);
  } finally { store.close(); }
});
