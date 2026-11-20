import { test } from "node:test";
import assert from "node:assert/strict";
import { admit } from "./admission.js";
import { buildCell } from "./build.js";
import { neighborMass } from "./mass.js";
import { SqliteStore } from "./store.js";
import { RELATIONS, type Cell, type SemanticVector } from "./types.js";

for (const relation of RELATIONS) {
  test(`admission stores ${relation} handle targets as traversable stable IDs`, () => {
    const store = new SqliteStore();
    try {
      const anchor = admit({ kind: "bel", title: "Delivery is healthy", body: "Observed baseline", confidence: 0.6 }, { store }).cell!;
      const result = admit({ kind: "obs", title: `Delivery ${relation} evidence`, body: "Measurement", confidence: 0.6,
        edges: [{ relation, target: anchor.handle }] }, { store });
      assert.equal(result.accepted, true);
      const source = result.cell!;
      assert.equal(source.edgesOut[0]?.target, anchor.key);
      assert.equal(store.get(source.key)?.edgesOut[0]?.target, anchor.key);
      assert.ok(store.neighbors(anchor.key).some(link => link.direction === "in" && link.cell.key === source.key));
      if (relation === "supports") assert.ok(store.get(anchor.key)!.scores.effective > anchor.scores.effective);
      if (relation === "contradicts" || relation === "concerns") assert.ok(store.get(anchor.key)!.scores.effective < anchor.scores.effective);
    } finally { store.close(); }
  });
}

test("ambiguous handles reject a relationship without selecting an arbitrary target", () => {
  const store = new SqliteStore();
  try {
    for (const key of ["dead1111-one", "dead1111-two"]) {
      store.put(buildCell({ kind: "bel", title: key, body: "Independent claim", confidence: 0.6 }, { key }));
    }
    const result = admit({ kind: "obs", title: "New contradiction", body: "Evidence", confidence: 0.6,
      edges: [{ relation: "contradicts", target: "bel_dead" }] }, { key: "new-source", store });
    assert.equal(result.accepted, false);
    assert.ok(result.issues.some(issue => issue.path === "edges[0].target" && /ambiguous/.test(issue.message)));
    assert.equal(store.get("new-source"), undefined);
  } finally { store.close(); }
});

test("a cell cannot supersede itself into a lineage cycle", () => {
  const store = new SqliteStore();
  try {
    const result = admit({ kind: "obs", title: "Self replacement", body: "Invalid lineage", confidence: 0.6,
      edges: [{ relation: "supersedes", target: "self" }] }, { key: "self", store });
    assert.equal(result.accepted, false);
    assert.equal(store.get("self"), undefined);
  } finally { store.close(); }
});

test("a failure after semantic persistence rolls back the complete correction", () => {
  class FailingStore extends SqliteStore {
    fail = false;
    override putSemanticVector(vector: SemanticVector): void {
      super.putSemanticVector(vector);
      if (this.fail) throw new Error("injected persistence failure");
    }
  }
  const store = new FailingStore();
  try {
    const anchor = admit({ kind: "bel", title: "Original delivery promise", body: "Prior", confidence: 0.6 }, { store }).cell!;
    const claim = admit({ kind: "bel", title: "Downstream claim", body: "Prior", confidence: 0.6 }, { store }).cell!;
    store.putHyperedge({ id: "evidence-bundle", kind: "evidence-set", title: "Delivery evidence", members: [], metadata: {}, createdAt: anchor.createdAt });
    const before = { cells: store.all(), stats: store.stats(), bundle: store.getHyperedge("evidence-bundle"), vectors: store.listSemanticVectorIds() };
    store.fail = true;
    assert.throws(() => admit({ kind: "ver", title: "Zircon corrected delivery", body: "Correction", confidence: 0.8,
      edges: [{ relation: "supersedes", target: anchor.key }, { relation: "contradicts", target: claim.key }],
      hyperedges: [{ id: "evidence-bundle" }] }, { key: "new-correction", store }), /injected persistence failure/);
    assert.deepEqual(store.all(), before.cells);
    assert.deepEqual(store.stats(), before.stats);
    assert.deepEqual(store.getHyperedge("evidence-bundle"), before.bundle);
    assert.deepEqual(store.listSemanticVectorIds(), before.vectors);
    assert.equal(store.search("zircon").length, 0);
    // The transaction was released: a later admission can succeed.
    store.fail = false;
    assert.equal(admit({ kind: "obs", title: "Subsequent reading", body: "Healthy", confidence: 0.6 }, { store }).accepted, true);
  } finally { store.close(); }
});

for (const relation of ["supports", "contradicts"] as const) {
  test(`superseding ${relation} evidence immediately refreshes its former target`, () => {
    const store = new SqliteStore();
    try {
      const claim = admit({ kind: "bel", title: "Delivery claim", body: "Baseline", confidence: 0.6 }, { store }).cell!;
      const old = admit({ kind: "obs", title: "Old measurement", body: "Outdated", confidence: 0.6,
        edges: [{ relation, target: claim.key }] }, { store }).cell!;
      assert.notEqual(store.get(claim.key)!.scores.effective, claim.scores.effective);
      admit({ kind: "obs", title: "Measurement withdrawn", body: "Instrument fault", confidence: 0.6,
        edges: [{ relation: "supersedes", target: old.key }] }, { store });
      assert.deepEqual(neighborMass(store, claim.key), { supportMass: 0, challengeMass: 0 });
      assert.equal(store.get(claim.key)!.scores.effective, claim.scores.effective);
    } finally { store.close(); }
  });
}

test("inactive and self-authored incoming evidence cannot inflate or depress confidence", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "bel", title: "Claim", body: "Baseline", confidence: 0.6,
      edges: [{ relation: "supports", target: "claim" }] }, { key: "claim" }));
    for (const status of ["superseded", "annexed"] as Cell["status"][]) {
      const source = buildCell({ kind: "obs", title: status, body: "Inactive", confidence: 0.6,
        edges: [{ relation: "contradicts", target: "claim" }] }, { key: status });
      source.status = status;
      store.put(source);
    }
    assert.deepEqual(neighborMass(store, "claim"), { supportMass: 0, challengeMass: 0 });
  } finally { store.close(); }
});
