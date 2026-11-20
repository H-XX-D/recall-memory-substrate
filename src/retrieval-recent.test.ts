import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCell } from "./build.js";
import { compile, compileContext, formatContextPacket } from "./compile.js";
import { SqliteStore } from "./store.js";
import { FederatedReadStore } from "./federated-store.js";

function seed(store: SqliteStore): void {
  for (let i = 0; i < 60; i++) store.put(buildCell({ kind: "ver", title: `Atlas write pipeline rollback tested ${i}`, body: "Historical pipeline evidence", entities: ["Atlas"], confidence: 0.9 }, { key: `historical-${i}`, now: "2025-01-01T00:00:00Z" }));
  store.put(buildCell({ kind: "ver", title: "Atlas atomic writes verification", body: "Atomic writes now verified. " + "Detailed evidence explanation. ".repeat(150), entities: ["Atlas"], confidence: 0.9 }, { key: "fresh", now: "2026-09-01T00:00:00Z" }));
}

test("dense historical matches cannot hide a fresh explicit-subject verification", () => {
  const store = new SqliteStore();
  try {
    seed(store);
    const query = "Atlas write pipeline rollback tested";
    assert.ok(!store.search(query, { limit: 30, minimumShouldMatch: 2 }).some(h => h.cell.key === "fresh"), "fixture must reproduce candidate starvation");
    const packet = compileContext(store, query, { graphDepth: 0, includeHealth: false }, new Date("2026-09-23T00:00:00Z"));
    assert.ok(formatContextPacket(packet).includes("[ver:fresh]"));
    assert.ok(packet.relevantMemory[0]?.includes("historical-"), "strongest historical evidence stays first");
    assert.equal(packet.relevantMemory.length, 10);
    assert.ok(compile(store, query).hits.some(h => h.cell.key === "fresh"));
    assert.ok(!compileContext(store, query, { limit: 1 }).expansionHandles.includes("fresh"), "one-result exact ranking stays lexical");
  } finally { store.close(); }
});

test("recent subject filtering runs before the limit in FTS and LIKE", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "Atlas write integrity", body: "Evidence", entities: ["Atlas-Core"], confidence: 0.9 }, { key: "subject", now: "2026-08-01T00:00:00Z" }));
    for (let i = 0; i < 40; i++) store.put(buildCell({ kind: "ver", title: `Atlas write mentioned by another project ${i}`, body: "Incidental mention", entities: ["Other"], confidence: 0.9 }, { key: `noise-${i}`, now: "2026-09-01T00:00:00Z" }));
    for (const fallback of [false, true]) {
      if (fallback) (store as unknown as { ftsEnabled: boolean }).ftsEnabled = false;
      const hits = store.search("Atlas write", { limit: 1, minimumShouldMatch: 2, focusOnly: true, subjectOnly: true, order: "recent" });
      assert.deepEqual(hits.map(h => h.cell.key), ["subject"]);
    }
  } finally { store.close(); }
});

test("recent subject matches require full names, task coverage and active state", () => {
  const store = new SqliteStore();
  try {
    for (const [key, title, entity] of [["right", "Nine Lives offline release", "Nine Lives"], ["partial", "Nine planets offline release", "Nine Planets"], ["thin", "Nine Lives campaign", "Nine Lives"], ["inactive", "Nine Lives offline game", "Nine Lives"]]) {
      const cell = buildCell({ kind: "ver", title: title!, body: "Evidence", entities: [entity!], confidence: 0.9 }, { key: key! });
      if (key === "inactive") cell.status = "superseded";
      store.put(cell);
    }
    assert.deepEqual(store.search("Nine Lives offline", { minimumShouldMatch: 3, focusOnly: true, subjectOnly: true, order: "recent" }).map(h => h.cell.key), ["right"]);
    assert.equal(compileContext(store, "all of these").expansionHandles.length, 0);
    assert.equal(store.search("Nine offline", { minimumShouldMatch: 2, subjectOnly: true }).length, 0, "partial multiword names are not subjects");
  } finally { store.close(); }
});

test("recent search orders qualified records across graphs before the union limit", () => {
  const a = new SqliteStore(), b = new SqliteStore();
  const union = new FederatedReadStore([{ graph: "a", store: a }, { graph: "b", store: b }]);
  try {
    a.put(buildCell({ kind: "ver", title: "Atlas write tested", body: "Evidence", entities: ["Atlas"], confidence: 0.9 }, { key: "same", now: "2025-01-01T00:00:00Z" }));
    b.put(buildCell({ kind: "ver", title: "Atlas write verified", body: "Evidence ".repeat(100), entities: ["Atlas"], confidence: 0.9 }, { key: "same", now: "2026-09-01T00:00:00Z" }));
    assert.deepEqual(union.search("Atlas write", { limit: 1, minimumShouldMatch: 2, focusOnly: true, subjectOnly: true, order: "recent" }).map(h => h.cell.key), ["b:same"]);
  } finally { union.close(); a.close(); b.close(); }
});

test("FTS identity tags weigh more than incidental body mentions", () => {
  const store = new SqliteStore();
  try {
    for (const [key, entity, body] of [["a-body", "filler", "quartz"], ["b-tag", "quartz", "filler"]]) {
      const c = buildCell({ kind: "obs", title: "Equal length record", body: body!, entities: [entity!], confidence: 0.8 }, { key: key! });
      c.summary = "Neutral summary";
      store.put(c);
    }
    const hits = store.search("quartz");
    assert.equal(hits[0]?.cell.key, "b-tag");
    assert.ok(hits[0]!.score > hits[1]!.score);
  } finally { store.close(); }
});

test("named subject queries reject other tagged projects but retain untagged evidence", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "Atlas write verification", body: "Evidence", entities: ["Atlas"], confidence: 0.9 }, { key: "subject" }));
    store.put(buildCell({ kind: "ver", title: "Atlas write rollback proof", body: "Evidence", confidence: 0.9 }, { key: "untagged" }));
    store.put(buildCell({ kind: "ver", title: "Other tool write rollback proof", body: "Atlas used to record this unrelated result", entities: ["Other"], confidence: 0.9 }, { key: "unrelated" }));
    const packet = compileContext(store, "Atlas write rollback", { graphDepth: 0 });
    assert.ok(packet.expansionHandles.includes("subject"));
    assert.ok(packet.expansionHandles.includes("untagged"));
    assert.ok(!packet.expansionHandles.includes("unrelated"));
    assert.ok(compileContext(store, "Other write rollback").expansionHandles.includes("unrelated"));
  } finally { store.close(); }
});

test("repository and versioned entity names retain the requested subject without matching other repos", () => {
  const store = new SqliteStore();
  try {
    for (const [key, entity] of [["namespaced", "owner/Quartz#123"], ["versioned", "Quartz 2.1.0"], ["wrong", "owner/Other"]]) store.put(buildCell({ kind: "ver", title: "Quartz numerical composition verified", body: "Evidence", entities: [entity!], confidence: 0.9 }, { key: key! }));
    const keys = compileContext(store, "Quartz numerical composition").expansionHandles;
    assert.ok(keys.includes("namespaced")); assert.ok(keys.includes("versioned")); assert.ok(!keys.includes("wrong"));
  } finally { store.close(); }
});

test("entity preferences preserve the strongest lexical evidence for a descriptive query", () => {
  const store = new SqliteStore();
  try {
    store.put(buildCell({ kind: "ver", title: "Repeated Quartz audit confirms unchanged source across seven paths", body: "Reused earlier native and MCP test evidence", entities: ["Quartz"], confidence: 0.9 }, { key: "answer" }));
    store.put(buildCell({ kind: "dec", title: "MCP server interface", body: "Native source loading uses the protocol", entities: ["MCP"], confidence: 0.9 }, { key: "tool-mention" }));
    const query = "seven paths unchanged source reused earlier native MCP";
    assert.equal(store.search(query, { minimumShouldMatch: 3 })[0]?.cell.key, "answer", "the exact evidence is present and already ranks first");
    const packet = compileContext(store, query, { graphDepth: 0 });
    assert.ok(packet.expansionHandles.includes("answer"), "a shared tool tag must not discard stronger evidence tagged with its actual project");
  } finally { store.close(); }
});
