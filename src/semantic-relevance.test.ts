import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCell } from "./build.js";
import { SqliteStore } from "./store.js";
import { indexCell, semanticSearch } from "./semantic.js";

test("semantic search abstains on empty and procedural queries instead of returning arbitrary indexed cells", () => {
  const store = new SqliteStore();
  try {
    const cell = buildCell({ kind: "obs", title: "All of these physics equations were tested using Recall", body: "Unrelated tensor equations", confidence: 0.8 }, { key: "unrelated" });
    store.put(cell); indexCell(cell, store);
    for (const query of ["", "   ", "all of these", "use Recall to check and review", "please try again and make things better"]) assert.deepEqual(semanticSearch(query, store), [], query);
    assert.equal(semanticSearch("tensor equations", store)[0]?.cell.key, "unrelated");
  } finally { store.close(); }
});
