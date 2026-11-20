import { test } from "node:test";
import assert from "node:assert/strict";
import { admit } from "./admission.js";
import { SqliteStore } from "./store.js";
import type { WriteProposal } from "./types.js";

const base: WriteProposal = {
  kind: "ver", title: "Offline reader evaluation", body: "The observed evaluation result is unchanged.",
  confidence: 0.6, lifecycle: ["installed"], props: { evaluationOnly: false },
};

test("same-text supersession applies corrected metadata and retains the original lineage", () => {
  const store = new SqliteStore();
  try {
    const original = admit(base, { store, key: "aaaa0001" }).cell!;
    const proposal: WriteProposal = { ...base, operation: "supersede", lifecycle: ["evaluated", "tested"], props: { evaluationOnly: true },
      edges: [{ relation: "supersedes", target: original.handle }] };
    const result = admit(proposal, { store, key: "bbbb0002" });
    assert.equal(result.accepted, true);
    assert.equal(result.cell?.key, "bbbb0002");
    assert.equal(store.get(original.key)?.status, "superseded");
    assert.deepEqual(result.cell?.tags.lifecycle, ["evaluated", "tested"]);
    assert.deepEqual(result.cell?.props, { evaluationOnly: true });
    assert.ok(result.cell?.lineage.includes(original.key));
    assert.equal(result.cell?.edgesOut[0]?.target, original.key);

    const retry = admit(proposal, { store, key: "cccc0003" });
    assert.equal(retry.cell?.key, "bbbb0002", "replaying an already completed correction remains idempotent");
    assert.ok(retry.warnings.some(warning => warning.includes("deduplicated")));
    assert.equal(store.all().length, 2);
    assert.equal(store.active().length, 1);
  } finally { store.close(); }
});

test("a content duplicate cannot suppress an explicitly requested active supersession elsewhere", () => {
  const store = new SqliteStore();
  try {
    const existing = admit(base, { store, key: "aaaa0001" }).cell!;
    const target = admit({ ...base, title: "Old interpretation", body: "Old wording" }, { store, key: "bbbb0002" }).cell!;
    const result = admit({ ...base, edges: [{ relation: "supersedes", target: target.key }] }, { store, key: "cccc0003" });
    assert.equal(result.cell?.key, "cccc0003");
    assert.equal(store.get(target.key)?.status, "superseded");
    assert.equal(store.get(existing.key)?.status, "active", "an unrelated same-text record must not be retired implicitly");
  } finally { store.close(); }
});

test("failed same-text correction rolls back the new row and the original status", () => {
  const store = new SqliteStore();
  try {
    const original = admit(base, { store, key: "aaaa0001" }).cell!;
    const put = store.put.bind(store);
    store.put = cell => { put(cell); if (cell.key === original.key && cell.status === "superseded") throw new Error("injected supersession failure"); };
    assert.throws(() => admit({ ...base, edges: [{ relation: "supersedes", target: original.key }] }, { store, key: "bbbb0002" }), /injected supersession failure/);
    assert.equal(store.get(original.key)?.status, "active");
    assert.equal(store.get("bbbb0002"), undefined);
    assert.equal(store.all().length, 1);
  } finally { store.close(); }
});

test("same-text corrections still validate every relationship before applying supersession", () => {
  const store = new SqliteStore();
  try {
    const original = admit(base, { store, key: "aaaa0001" }).cell!;
    const result = admit({ ...base, edges: [{ relation: "supersedes", target: original.key }, { relation: "depends_on", target: "missing" }] }, { store, key: "bbbb0002" });
    assert.equal(result.accepted, false);
    assert.equal(store.get(original.key)?.status, "active");
    assert.equal(store.get("bbbb0002"), undefined);
  } finally { store.close(); }
});
