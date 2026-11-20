import { test } from "node:test";
import assert from "node:assert/strict";
import { actorCalibrationFactor, actorOutcomes } from "./actors.js";
import { buildCell } from "./build.js";
import { SqliteStore } from "./store.js";

test("unresolved writes and superseded measurements are not binary calibration outcomes", () => {
  const store = new SqliteStore();
  try {
    for (let i = 0; i < 10; i += 1) {
      const cell = buildCell({ kind: "obs", title: `Temperature ${i}`, body: "A changing reading", confidence: 0.9, owner: "meter" }, { key: `reading-${i}` });
      if (i < 9) cell.status = "superseded";
      store.put(cell);
    }
    assert.deepEqual(actorOutcomes(store, "meter"), []);
    assert.equal(actorCalibrationFactor(store, "meter"), 1);
  } finally { store.close(); }
});

test("calibration uses verified outcomes, skipping disputed, self-referential and unverified evidence", () => {
  const store = new SqliteStore();
  try {
    for (const key of ["supported", "contradicted", "disputed", "unverified", "self"]) {
      store.put(buildCell({ kind: "ver", title: key, body: "Claim", confidence: 0.9, owner: "writer", verification: "tested",
        edges: key === "self" ? [{ relation: "supports", target: "self" }] : [] }, { key }));
    }
    for (const [key, target, relation, verification] of [
      ["proof", "supported", "supports", "tested"],
      ["refutation", "contradicted", "contradicts", "external"],
      ["one-side", "disputed", "supports", "checked"],
      ["other-side", "disputed", "contradicts", "tested"],
      ["untested", "unverified", "contradicts", "unverified"],
    ] as const) store.put(buildCell({ kind: "ver", title: key, body: "Result", confidence: 0.8, owner: "auditor", verification,
      edges: [{ relation, target }] }, { key }));
    assert.deepEqual(actorOutcomes(store, "writer"), [
      { confidence: 0.9, contradicted: false }, { confidence: 0.9, contradicted: true },
    ]);
    assert.equal(actorCalibrationFactor(store, "writer"), 1); // Only two resolved outcomes.
  } finally { store.close(); }
});

test("retired verification no longer resolves an actor outcome", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "obs", title: "Claim", body: "Claim", confidence: 0.9, owner: "writer" }, { key: "claim" }));
    const witness = buildCell({ kind: "ver", title: "Old test", body: "Old result", confidence: 0.8, verification: "tested",
      edges: [{ relation: "contradicts", target: "claim" }] }, { key: "test" });
    witness.status = "superseded";
    store.put(witness);
    assert.deepEqual(actorOutcomes(store, "writer"), []);
  } finally { store.close(); }
});
