import { test } from "node:test";
import assert from "node:assert/strict";
import { admit } from "./admission.js";
import { buildCell } from "./build.js";
import { inspectCell, resolveCell } from "./cell-context.js";
import { FederatedReadStore } from "./federated-store.js";
import { handleMcpRequest } from "./mcp-server.js";
import { resolveCellReference } from "./references.js";
import { hashEmbedding, semanticSearch } from "./semantic.js";
import { SqliteStore } from "./store.js";

function expand(store: SqliteStore, idOrAddress: string, options: Record<string, unknown> = {}) {
  const response = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "recall_cell", arguments: { idOrAddress, ...options },
  } }, store)!;
  assert.equal(response.error, undefined);
  return JSON.parse((response.result as { content: { text: string }[] }).content[0]!.text);
}

test("MCP exact field expansion returns the requested value without unrelated bodies", () => {
  const store = new SqliteStore();
  try {
    const cell = admit({ kind: "obs", title: "Measured latency", summary: "p95 was 35ms", body: "Large report ".repeat(2000), confidence: 0.6 }, { store }).cell!;
    const result = expand(store, `${cell.key}#content.summary`);
    assert.equal(result.requestedField.value, cell.summary);
    assert.equal(result.body, undefined);
    assert.ok(JSON.stringify(result).length < 500);
    assert.throws(() => inspectCell(store, `${cell.key}#scores.missing`), /unknown.*field/i);
  } finally { store.close(); }
});

test("MCP expansion exposes provenance and bounded incoming challenges without copying neighbors", () => {
  const store = new SqliteStore();
  try {
    const claim = admit({ kind: "bel", title: "Service is stable", body: "Claim", sourceRefs: ["artifact://run/123"], confidence: 0.6 }, { store }).cell!;
    for (let i = 0; i < 3; i += 1) admit({ kind: "ver", title: `Failure ${i}`, body: "Long incident report ".repeat(500), confidence: 0.6,
      edges: [{ relation: "contradicts", target: claim.key }] }, { key: `failure-${i}`, store });
    const result = expand(store, claim.key, { neighborLimit: 2 });
    assert.deepEqual(result.sourceRefs, claim.sourceRefs);
    assert.deepEqual(result.provenance, claim.provenance);
    assert.equal(result.relationships.length, 2);
    assert.ok(result.relationships.every((link: any) => link.direction === "in" && link.relation === "contradicts" && link.body === undefined));
    assert.equal(result.neighborhood.total, 3);
    assert.equal(result.neighborhood.nextOffset, 2);
    const more = expand(store, claim.key, { neighborLimit: 2, neighborOffset: 2 });
    assert.equal(more.relationships.length, 1);
    assert.equal(more.neighborhood.nextOffset, null);
    assert.equal(new Set([...result.relationships, ...more.relationships].map(link => link.id)).size, 3);
  } finally { store.close(); }
});

test("qualified references never fall through to a different graph", () => {
  const home = new SqliteStore();
  const work = new SqliteStore();
  const union = new FederatedReadStore([{ graph: "home", store: home }, { graph: "work", store: work }]);
  try {
    const cell = buildCell({ kind: "obs", title: "Home only", body: "Home record", confidence: 0.6 }, { key: "abcd1234-full" });
    home.put(cell);
    assert.equal(resolveCell(union, "work:abcd1234-full"), undefined);
    assert.equal(resolveCell(union, `work:${cell.handle}`), undefined);
    assert.equal(resolveCellReference("work:abcd1234-full#body", union).cell, null);
    assert.equal(resolveCell(union, "recall://cell/home/abcd1234-full")?.key, "home:abcd1234-full");
    assert.equal(resolveCellReference("recall://cell/work/abcd1234-full#body", union).cell, null);
  } finally { union.close(); home.close(); work.close(); }
});

test("bare IDs and handles shared across graphs require a graph qualifier", () => {
  const home = new SqliteStore();
  const work = new SqliteStore();
  const union = new FederatedReadStore([{ graph: "home", store: home }, { graph: "work", store: work }]);
  try {
    const cell = buildCell({ kind: "obs", title: "Shared original", body: "Original", confidence: 0.6 }, { key: "abcd1234-full" });
    home.put(cell); work.put({ ...cell, body: "Project revision" });
    assert.throws(() => resolveCell(union, cell.key), /ambiguous/i);
    assert.throws(() => resolveCell(union, cell.handle), /ambiguous/i);
    assert.equal(resolveCell(union, `work:${cell.key}`)?.body, "Project revision");
  } finally { union.close(); home.close(); work.close(); }
});

test("short ID expansion uses the indexed prefix lookup without reading the entire graph", () => {
  class NoScanStore extends SqliteStore {
    override all(): never { throw new Error("full graph scan is forbidden for this probe"); }
  }
  const store = new NoScanStore();
  try {
    store.put(buildCell({ kind: "obs", title: "Addressable", body: "Record", confidence: 0.6 }, { key: "abcd1234-full" }));
    assert.equal(resolveCell(store, "abcd1234")?.key, "abcd1234-full");
  } finally { store.close(); }
});

test("semantic search excludes another embedding model even when dimensions match", () => {
  const store = new SqliteStore();
  try {
    const cell = buildCell({ kind: "obs", title: "Wrong model", body: "Record", confidence: 0.6 }, { key: "other" });
    store.put(cell);
    store.putSemanticVector({ nodeId: cell.key, backend: "other:model", dims: 256, vector: hashEmbedding("delivery latency"), indexedAt: cell.createdAt });
    assert.deepEqual(semanticSearch("delivery latency", store), []);
  } finally { store.close(); }
});

test("inactive records and orphan vectors cannot consume semantic result slots", () => {
  const store = new SqliteStore();
  try {
    for (const [key, status] of [["a-obsolete", "superseded"], ["b-current", "active"]] as const) {
      const cell = buildCell({ kind: "obs", title: key, body: "Record", confidence: 0.6 }, { key });
      cell.status = status;
      store.put(cell);
      store.putSemanticVector({ nodeId: key, backend: "hash:v1", dims: 256, vector: hashEmbedding("delivery latency"), indexedAt: cell.createdAt });
    }
    store.putSemanticVector({ nodeId: "a-orphan", backend: "hash:v1", dims: 256, vector: hashEmbedding("delivery latency"), indexedAt: new Date().toISOString() });
    assert.deepEqual(semanticSearch("delivery latency", store, { limit: 1 }).map(hit => hit.cell.key), ["b-current"]);
    assert.deepEqual(semanticSearch("delivery latency", store, { limit: -1 }), []);
  } finally { store.close(); }
});
