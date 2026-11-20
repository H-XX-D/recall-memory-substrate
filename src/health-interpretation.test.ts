import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCell } from "./build.js";
import { SqliteStore } from "./store.js";
import { analyzeMemory, memoryHealthToProposal } from "./analysis.js";
import { compileContext } from "./compile.js";
import { FederatedReadStore } from "./federated-store.js";

function fixture(): SqliteStore {
  const store = new SqliteStore();
  store.put(buildCell({ kind: "tsk", title: "Evaluate cobalt release", body: "Check the evidence", confidence: 0.9 }, { key: "task" }));
  store.put(buildCell({ kind: "rsk", title: "Cobalt release needs a rollback check", body: "An operational concern about this task", confidence: 0.9, concern: 0.4,
    edges: [{ relation: "concerns", target: "task", weight: -0.5 }] }, { key: "risk" }));
  return store;
}

test("health preserves concern findings without calling them contradictions", () => {
  const store = fixture();
  try {
    const report = analyzeMemory(store);
    assert.ok(report.contradictions.some(finding => finding.relation === "concerns"), "the legacy combined collection remains compatible");
    assert.ok(report.nextActions.some(line => /Review 1 concern\(s\)/.test(line) && line.includes("(risk)") && line.includes("(task)")));
    assert.ok(report.nextActions.every(line => !line.includes("contradiction(s)")));
  } finally { store.close(); }
});

test("mixed health findings distinguish authored contradictions from operational concerns", () => {
  const store = fixture();
  try {
    store.put(buildCell({ kind: "bel", title: "Cobalt release is reproducible", body: "Claim", confidence: 0.8 }, { key: "claim" }));
    store.put(buildCell({ kind: "ver", title: "Cobalt release reproduction fails", body: "Counterevidence", confidence: 0.9,
      edges: [{ relation: "contradicts", target: "claim", weight: -1 }] }, { key: "counterevidence" }));
    const actions = analyzeMemory(store).nextActions;
    assert.ok(actions.some(line => /Review 1 authored contradiction\(s\)/.test(line) && line.includes("(counterevidence)") && line.includes("(claim)")));
    assert.ok(actions.some(line => /Review 1 concern\(s\)/.test(line) && line.includes("(risk)")));
    assert.ok(actions.every(line => !/Review 2 .*contradiction/.test(line)));
  } finally { store.close(); }
});

test("context health counts concerns separately while retaining their review route", () => {
  const store = fixture();
  try {
    const packet = compileContext(store, "Evaluate cobalt release", { budgetWords: 900 });
    assert.ok(packet.compilerState.some(line => line.includes("contradictions:0, concerns:1")));
    assert.ok(packet.conflicts.some(line => line.includes("[concerns:risk->task]")));
    assert.ok(packet.suggestedNextActions.some(line => /Review 1 concern\(s\) in this context/.test(line)));
    assert.ok(packet.suggestedNextActions.every(line => !line.includes("contradiction(s)")));
  } finally { store.close(); }
});

test("context review keeps the relevant concern ahead of a more severe incidental graph neighbor", () => {
  const store = fixture();
  try {
    store.put(buildCell({ kind: "rsk", title: "Historical investigation risk", body: "An earlier investigation", confidence: 0.9, concern: 0.95,
      edges: [{ relation: "concerns", target: "task", weight: -0.5 }] }, { key: "distant" }));
    const packet = compileContext(store, "Evaluate cobalt release", { budgetWords: 900 });
    const review = packet.suggestedNextActions.find(line => line.includes("concern(s)"));
    assert.ok(review, "concern review action is present");
    assert.ok(review.includes("(risk)"), "the lexical entry concern should remain the first review target");
    assert.ok(!review.includes("(distant)"));
  } finally { store.close(); }
});

test("context contradiction counts exclude unrelated and inactive concern edges", () => {
  const store = fixture();
  try {
    store.put(buildCell({ kind: "ver", title: "Cobalt release counterevidence", body: "Evidence", confidence: 0.9,
      edges: [{ relation: "contradicts", target: "task", weight: -1 }] }, { key: "counterevidence" }));
    store.put(buildCell({ kind: "tsk", title: "Unrelated orchard", body: "Apples", confidence: 0.9 }, { key: "other" }));
    store.put(buildCell({ kind: "rsk", title: "Orchard concern", body: "Rain", confidence: 0.9,
      edges: [{ relation: "concerns", target: "other", weight: -0.5 }] }, { key: "other-risk" }));
    const inactive = buildCell({ kind: "rsk", title: "Cobalt release old concern", body: "Historical", confidence: 0.9,
      edges: [{ relation: "concerns", target: "task", weight: -0.5 }] }, { key: "inactive" });
    inactive.status = "superseded"; store.put(inactive);
    const packet = compileContext(store, "Evaluate cobalt release", { budgetWords: 900 });
    assert.ok(packet.compilerState.some(line => line.includes("contradictions:1, concerns:1")));
    assert.ok(packet.suggestedNextActions.some(line => /Review 1 authored contradiction\(s\) in this context/.test(line)));
    assert.ok(packet.conflicts.every(line => !line.includes("other-risk") && !line.includes("inactive")));
  } finally { store.close(); }
});

test("graph health examines records beyond the first thousand and across union members", () => {
  const a = new SqliteStore(), b = new SqliteStore();
  const union = new FederatedReadStore([{ graph: "a", store: a }, { graph: "b", store: b }]);
  try {
    for (let i = 0; i < 1000; i++) a.put(buildCell({ kind: "obs", title: `Routine evidence ${i}`, body: "Current", confidence: 0.9 }, { key: `cell-${i}` }));
    b.put(buildCell({ kind: "rsk", title: "Late risk requires review", body: "Expired evidence", confidence: 0.9, expiresAt: "2020-01-01T00:00:00Z",
      edges: [{ relation: "depends_on", target: "missing" }] }, { key: "late" }));
    const report = analyzeMemory(union);
    assert.equal(report.provenance.totalCells, report.stats.activeCells);
    assert.equal(report.provenance.totalCells, 1001);
    assert.ok(report.stale.some(finding => finding.key === "b:late"));
    assert.equal(report.dangling.total, 1);
  } finally { union.close(); a.close(); b.close(); }
});

test("health reports ambiguous legacy links without guessing or recommending blind deletion", () => {
  const store = new SqliteStore();
  try {
    for (const key of ["first", "second"]) {
      const cell = buildCell({ kind: "obs", title: `Evidence ${key}`, body: "Recorded", confidence: 0.9 }, { key });
      cell.handle = "obs_aabb"; store.put(cell);
    }
    store.put(buildCell({ kind: "obs", title: "Legacy source", body: "Needs disambiguation", confidence: 0.9,
      edges: [{ relation: "depends_on", target: "obs_aabb" }, { relation: "depends_on", target: "missing" }] }, { key: "source" }));
    const before = store.get("source")!.edgesOut;
    const report = analyzeMemory(store);
    assert.equal(report.dangling.total, 2);
    assert.deepEqual(report.dangling.byReason, { missing: 1, ambiguous: 1 });
    assert.equal(report.dangling.worst.find(edge => edge.target === "obs_aabb")?.reason, "ambiguous");
    assert.ok(report.nextActions.some(line => line.includes("Resolve 2 unresolved edge(s)")));
    assert.ok(report.nextActions.every(line => !/prune|delete/i.test(line)));
    assert.deepEqual(JSON.parse(memoryHealthToProposal(report).body).dangling.byReason, report.dangling.byReason);
    assert.deepEqual(store.get("source")!.edgesOut, before, "health is read-only");
  } finally { store.close(); }
});

test("health does not turn unexpected lookup errors into ordinary unresolved links", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "obs", title: "Legacy source", body: "Lookup needed", confidence: 0.9,
      edges: [{ relation: "depends_on", target: "missing" }] }, { key: "source" }));
    store.getByHandle = () => { throw new Error("database read failed"); };
    assert.throws(() => analyzeMemory(store), /database read failed/);
  } finally { store.close(); }
});
