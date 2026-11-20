import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCell } from "./build.js";
import { SqliteStore } from "./store.js";
import { FederatedReadStore } from "./federated-store.js";
import { compileContext, formatContextPacket } from "./compile.js";
import { fuseCandidates, TASK_CONTEXT_KIND_FACTOR } from "./retrieval.js";

test("a named deployment identifier cannot fall back to other approved deployments", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "Approved deployment", body: "We deploy the service after it is approved.", confidence: 0.9 }, { key: "other" }));
    assert.deepEqual(compileContext(store, "Where did we deploy project-7391 and who approved it?").expansionHandles, []);
    store.put(buildCell({ kind: "ver", title: "Approved project-7391 deployment", body: "We deploy project-7391 after it is approved.", confidence: 0.9 }, { key: "right" }));
    const packet = compileContext(store, "Where did we deploy project-7391 and who approved it?");
    assert.ok(packet.expansionHandles.includes("right"));
    assert.ok(!packet.expansionHandles.includes("other"));
  } finally { store.close(); }
});

test("specific numeric instance queries retain their instance instead of other completed certifications", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "Exact QPLIB certificate for 8616", body: "Only this instance is complete; the overall goal remains open.", entities: ["QPLIB"], confidence: 0.9 }, { key: "right" }));
    store.put(buildCell({ kind: "ver", title: "Exact QPLIB certificate goal complete", body: "Other instances", entities: ["QPLIB"], confidence: 0.9 }, { key: "other" }));
    const packet = compileContext(store, "Does the exact QPLIB 8616 certificate complete the goal?", { graphDepth: 0 });
    assert.ok(packet.expansionHandles.includes("right"));
    assert.ok(!packet.expansionHandles.includes("other"));
  } finally { store.close(); }
});

test("identifier anchors filter before local and union limits in FTS and LIKE", () => {
  const a = new SqliteStore(), b = new SqliteStore();
  const union = new FederatedReadStore([{ graph: "a", store: a }, { graph: "b", store: b }]);
  try {
    for (let i = 0; i < 30; i++) a.put(buildCell({ kind: "ver", title: "certificate complete", body: "unrelated", confidence: 0.9 }, { key: `other-${i}` }));
    b.put(buildCell({ kind: "ver", title: "certificate complete", body: "Instance 8616 alpha-7391", confidence: 0.9 }, { key: "right" }));
    for (const fallback of [false, true]) {
      if (fallback) for (const store of [a, b]) (store as unknown as { ftsEnabled: boolean }).ftsEnabled = false;
      assert.deepEqual(union.search("certificate complete", { limit: 1, minimumShouldMatch: 2, focusOnly: true, anchorTerms: ["8616", "alpha-7391"] }).map(h => h.cell.key), ["b:right"]);
      assert.deepEqual(union.search("certificate", { limit: 1, anchorTerms: ["missing-9999", "absent-5555"] }), []);
    }
  } finally { union.close(); a.close(); b.close(); }
});

test("identifier comparisons retrieve separate records and late identifiers still constrain retrieval", () => {
  const store = new SqliteStore();
  try {
    for (const instance of ["8616", "8785", "9999"]) store.put(buildCell({ kind: "ver", title: `Exact certificate for ${instance}`, body: "Evidence for this instance", confidence: 0.9 }, { key: instance }));
    const comparison = compileContext(store, "Compare the exact certificates for 8616 and 8785", { graphDepth: 0 });
    assert.deepEqual(new Set(comparison.expansionHandles), new Set(["8616", "8785"]));
    const long = compileContext(store, "Describe the exact certificate evidence and mathematical proof representation and verification procedure for instance 8616", { graphDepth: 0 });
    assert.ok(long.expansionHandles.includes("8616"));
    assert.ok(!long.expansionHandles.includes("9999"));
  } finally { store.close(); }
});

test("numeric quantities are not instance identifiers but explicit issue numbers are", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "Parser latency reduction", body: "Batching reduces latency to fifty milliseconds.", confidence: 0.9 }, { key: "latency" }));
    assert.ok(compileContext(store, "How did parser latency fall below 1000 milliseconds?", { graphDepth: 0 }).expansionHandles.includes("latency"));
    for (const issue of ["43", "2026", "9999"]) store.put(buildCell({ kind: "ver", title: `Issue ${issue} resolution`, body: "Resolution verified", confidence: 0.9 }, { key: `issue-${issue}` }));
    for (const issue of ["43", "2026"]) {
      assert.deepEqual(compileContext(store, `What is the resolution of issue ${issue}?`, { graphDepth: 0 }).expansionHandles, [`issue-${issue}`]);
    }
  } finally { store.close(); }
});

test("source-file anchors retain their filename instead of matching any source extension", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "Routing validation repair", body: "Changed route.ts after reproducing the bug.", confidence: 0.9 }, { key: "right" }));
    store.put(buildCell({ kind: "ver", title: "Routing validation repair", body: "Changed other.ts after reproducing the bug.", confidence: 0.9 }, { key: "other" }));
    assert.deepEqual(compileContext(store, "Describe the routing validation repair in route.ts", { graphDepth: 0 }).expansionHandles, ["right"]);
  } finally { store.close(); }
});

test("literal identifier anchors reject substring and stemming collisions before limits", () => {
  const a = new SqliteStore(), b = new SqliteStore();
  const union = new FederatedReadStore([{ graph: "a", store: a }, { graph: "b", store: b }]);
  try {
    a.put(buildCell({ kind: "ver", title: "Certificate verified", body: "Instance 18616 uses handler.py", confidence: 0.9 }, { key: "wrong" }));
    b.put(buildCell({ kind: "ver", title: "Certificate verified", body: "Instance 8616 uses handlers.py", confidence: 0.9 }, { key: "right" }));
    for (const fallback of [false, true]) {
      if (fallback) for (const store of [a, b]) (store as unknown as { ftsEnabled: boolean }).ftsEnabled = false;
      for (const anchor of ["8616", "handlers.py"]) {
        assert.deepEqual(union.search("certificate", { limit: 1, anchorTerms: [anchor] }).map(hit => hit.cell.key), ["b:right"]);
      }
    }
  } finally { union.close(); a.close(); b.close(); }
});

test("a checked reference with source evidence is not demoted as an ungrounded stub", () => {
  const now = new Date("2026-09-23T00:00:00Z");
  const checked = buildCell({ kind: "ref", title: "Corrected release advice", body: "Evidence-grounded revision", confidence: 0.9, verification: "checked", sourceRefs: ["audit.md"] }, { key: "checked", now: now.toISOString() });
  const stub = buildCell({ kind: "ref", title: "Release release release", body: "Release", confidence: 0.9 }, { key: "stub", now: now.toISOString() });
  const weak = buildCell({ kind: "obs", title: "Release process", body: "Context", confidence: 0.9 }, { key: "weak", now: now.toISOString() });
  const hits = fuseCandidates([{ cell: checked, bm25: 10, degree: 0 }, { cell: stub, bm25: 10, degree: 0 }, { cell: weak, bm25: 5, degree: 0 }], 3, now, { kindLexicalFactor: TASK_CONTEXT_KIND_FACTOR, taskQuery: "release advice" });
  assert.deepEqual(hits.map(h => h.cell.key), ["checked", "weak", "stub"]);
  const custom = fuseCandidates([{ cell: checked, bm25: 10, degree: 0 }, { cell: weak, bm25: 5, degree: 0 }], 2, now, { kindLexicalFactor: { ref: 0 }, taskQuery: "release advice" });
  assert.equal(custom[0]?.cell.key, "weak", "explicit caller weights remain authoritative");
});

test("visible context records expose their update date so historical claims can be distinguished", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "Quartz benchmark lead", body: "Historical evidence", confidence: 0.9 }, { key: "old", now: "2025-01-01T00:00:00Z" }));
    store.put(buildCell({ kind: "ver", title: "Quartz benchmark lead changed", body: "Current evidence", confidence: 0.9 }, { key: "new", now: "2026-09-23T00:00:00Z" }));
    const packet = compileContext(store, "Quartz benchmark lead", { budgetWords: 500 });
    const text = formatContextPacket(packet);
    assert.match(text, /updated\(2025-01-01\)/);
    assert.match(text, /updated\(2026-09-23\)/);
    assert.ok(packet.wordCount <= 500);
  } finally { store.close(); }
});
