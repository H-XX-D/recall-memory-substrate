import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCell } from "./build.js";
import { addHyperedge } from "./hyperedges.js";
import { traceImpact } from "./impact.js";
import { SqliteStore } from "./store.js";

test("traceImpact follows downstream dependency and derivation directions transitively", () => {
  const store = new SqliteStore(":memory:");
  store.put(buildCell({ kind: "obs", title: "CUDA kernel contract", body: "root", confidence: 0.8 }, { key: "root0001" }));
  store.put(buildCell({
    kind: "dec", title: "C++ bridge", body: "depends", confidence: 0.8,
    edges: [{ relation: "depends_on", target: "root0001" }],
  }, { key: "bridge01" }));
  store.put(buildCell({
    kind: "ver", title: "Rust wrapper verification", body: "derived", confidence: 0.8,
    edges: [{ relation: "derived_from", target: "bridge01" }],
  }, { key: "rust0001" }));
  // This is upstream of the root and must not be reported as downstream.
  store.put(buildCell({
    kind: "obs", title: "Kernel input", body: "upstream", confidence: 0.8,
    edges: [{ relation: "supports", target: "root0001" }],
  }, { key: "input001" }));

  const report = traceImpact(store, "root0001");
  assert.deepEqual(report.affected.map((row) => [row.key, row.via, row.depth]), [
    ["bridge01", "depends_on", 1],
    ["rust0001", "derived_from", 2],
  ]);
  assert.equal(report.affected.some((row) => row.key === "input001"), false);
  store.close();
});

test("traceImpact propagates outward claim effects and is cycle safe", () => {
  const store = new SqliteStore(":memory:");
  store.put(buildCell({
    kind: "obs", title: "Evidence", body: "root", confidence: 0.8,
    edges: [{ relation: "supports", target: "claim001" }],
  }, { key: "root0001" }));
  store.put(buildCell({
    kind: "bel", title: "Claim", body: "claim", confidence: 0.8,
    edges: [{ relation: "depends_on", target: "root0001" }],
  }, { key: "claim001" }));

  const report = traceImpact(store, "root0001");
  assert.deepEqual(report.affected.map((row) => row.key), ["claim001"]);
  assert.equal(report.truncated, false);
  store.close();
});

test("traceImpact reports shared code refs and hyperedges as one-hop attachments", () => {
  const store = new SqliteStore(":memory:");
  store.put(buildCell({
    kind: "obs", title: "FFI contract", body: "root", confidence: 0.8,
    sourceRefs: ["src/bridge.cpp"],
  }, { key: "root0001" }));
  store.put(buildCell({
    kind: "ver", title: "Bridge test", body: "test", confidence: 0.8,
    sourceRefs: ["src/bridge.cpp"],
  }, { key: "shared01" }));
  store.put(buildCell({ kind: "dec", title: "ABI package", body: "bundle", confidence: 0.8 }, { key: "bundle01" }));
  addHyperedge(store, {
    id: "ffi-bundle", kind: "integration", title: "C++ Rust boundary",
    members: ["root0001", "bundle01"],
  });

  const report = traceImpact(store, "root0001");
  assert.deepEqual(report.attached.map((row) => [row.key, row.via]), [
    ["shared01", "shared_source_ref"],
    ["bundle01", "hyperedge"],
  ]);
  store.close();
});

test("traceImpact reports an active superseding replacement as an attachment", () => {
  const store = new SqliteStore(":memory:");
  const old = buildCell({ kind: "dec", title: "Old ABI", body: "old", confidence: 0.8 }, { key: "old00001" });
  old.status = "superseded";
  store.put(old);
  store.put(buildCell({
    kind: "dec", title: "Current ABI", body: "new", confidence: 0.8,
    edges: [{ relation: "supersedes", target: "old00001" }],
  }, { key: "new00001" }));

  const report = traceImpact(store, "old00001");
  assert.deepEqual(report.attached.map((row) => [row.key, row.via, row.detail]), [
    ["new00001", "supersedes", "active replacement"],
  ]);
  store.close();
});

test("traceImpact enforces the report cap and marks truncation", () => {
  const store = new SqliteStore(":memory:");
  store.put(buildCell({ kind: "obs", title: "Root", body: "root", confidence: 0.8 }, { key: "root0001" }));
  for (const key of ["dep00001", "dep00002", "dep00003"]) {
    store.put(buildCell({
      kind: "tsk", title: key, body: "dependent", confidence: 0.8,
      edges: [{ relation: "depends_on", target: "root0001" }],
    }, { key }));
  }
  const report = traceImpact(store, "root0001", { limit: 2 });
  assert.equal(report.affected.length, 2);
  assert.equal(report.truncated, true);
  store.close();
});

test("traceImpact marks truncation when the depth cap hides an eligible dependent", () => {
  const store = new SqliteStore(":memory:");
  store.put(buildCell({ kind: "obs", title: "Root", body: "root", confidence: 0.8 }, { key: "root0001" }));
  store.put(buildCell({
    kind: "tsk", title: "Child", body: "child", confidence: 0.8,
    edges: [{ relation: "depends_on", target: "root0001" }],
  }, { key: "child001" }));
  store.put(buildCell({
    kind: "tsk", title: "Grandchild", body: "grandchild", confidence: 0.8,
    edges: [{ relation: "depends_on", target: "child001" }],
  }, { key: "grand001" }));

  const report = traceImpact(store, "root0001", { maxDepth: 1 });
  assert.deepEqual(report.affected.map((row) => row.key), ["child001"]);
  assert.equal(report.truncated, true);
  store.close();
});

test("traceImpact does not mark truncation when the depth boundary is a leaf", () => {
  const store = new SqliteStore(":memory:");
  store.put(buildCell({ kind: "obs", title: "Root", body: "root", confidence: 0.8 }, { key: "root0001" }));
  store.put(buildCell({
    kind: "tsk", title: "Child", body: "child", confidence: 0.8,
    edges: [{ relation: "depends_on", target: "root0001" }],
  }, { key: "child001" }));

  const report = traceImpact(store, "root0001", { maxDepth: 1 });
  assert.deepEqual(report.affected.map((row) => row.key), ["child001"]);
  assert.equal(report.truncated, false);
  store.close();
});

test("traceImpact marks truncation when attachment families exceed remaining capacity", () => {
  const store = new SqliteStore(":memory:");
  store.put(buildCell({
    kind: "obs", title: "Root", body: "root", confidence: 0.8,
    sourceRefs: ["src/shared.ts"],
  }, { key: "root0001" }));
  store.put(buildCell({
    kind: "ver", title: "Shared ref", body: "shared", confidence: 0.8,
    sourceRefs: ["src/shared.ts"],
  }, { key: "shared01" }));
  store.put(buildCell({ kind: "dec", title: "Bundle peer", body: "peer", confidence: 0.8 }, { key: "bundle01" }));
  addHyperedge(store, {
    id: "impact-bundle", kind: "integration", title: "Impact bundle",
    members: ["root0001", "bundle01"],
  });

  const report = traceImpact(store, "root0001", { limit: 1 });
  assert.deepEqual(report.attached.map((row) => row.key), ["shared01"]);
  assert.equal(report.truncated, true);
  store.close();
});
