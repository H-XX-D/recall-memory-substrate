import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCell } from "./build.js";
import { runCli } from "./cli.js";
import { repairEdgeTargets } from "./edge-repair.js";
import { SqliteStore } from "./store.js";
import type { Cell } from "./types.js";

function seed(store: SqliteStore) {
  const target = buildCell({ kind: "bel", title: "Legacy claim", body: "Claim", confidence: 0.6 }, { key: "abcd-target" });
  const source = buildCell({ kind: "ver", title: "Legacy evidence", body: "Evidence", confidence: 0.8,
    edges: [{ relation: "contradicts", target: target.handle }] }, { key: "evidence" });
  store.put(target); store.put(source);
  return { target, source };
}

test("edge repair previews without mutation, applies atomically, and is idempotent", () => {
  const store = new SqliteStore();
  try {
    const { target, source } = seed(store);
    const before = store.all();
    const plan = repairEdgeTargets(store);
    assert.equal(plan.applied, false);
    assert.equal(plan.changes.length, 1);
    assert.deepEqual(store.all(), before);
    assert.equal(repairEdgeTargets(store, { apply: true }).applied, true);
    assert.equal(store.get(source.key)!.edgesOut[0]!.target, target.key);
    assert.ok(store.get(target.key)!.scores.effective < target.scores.effective);
    assert.equal(repairEdgeTargets(store, { apply: true }).changes.length, 0);
    assert.equal(store.get(source.key)!.updatedAt, source.updatedAt);
  } finally { store.close(); }
});

test("edge repair preserves ambiguous targets and conflicting duplicate weights for review", () => {
  const store = new SqliteStore();
  try {
    const { target, source } = seed(store);
    for (const key of ["dead-one", "dead-two"]) store.put(buildCell({ kind: "bel", title: key, body: "Claim", confidence: 0.6 }, { key }));
    source.edgesOut.push({ source: source.key, relation: "contradicts", target: target.key, weight: -0.5 },
      { source: source.key, relation: "supports", target: "bel_dead", weight: 1 });
    store.put(source);
    const before = store.all();
    const result = repairEdgeTargets(store, { apply: true });
    assert.deepEqual(new Set(result.unresolved.map(issue => issue.reason)), new Set(["ambiguous", "conflicting-weight"]));
    assert.equal(result.changes.length, 0);
    assert.deepEqual(store.all(), before);
  } finally { store.close(); }
});

test("an interrupted repair rolls back links and refreshed scores together", () => {
  class FailingStore extends SqliteStore {
    fail = false;
    override put(cell: Cell): void {
      super.put(cell);
      if (this.fail && cell.key === "abcd-target") throw new Error("injected refresh failure");
    }
  }
  const store = new FailingStore();
  try {
    seed(store);
    const before = store.all();
    store.fail = true;
    assert.throws(() => repairEdgeTargets(store, { apply: true }), /injected refresh failure/);
    assert.deepEqual(store.all(), before);
  } finally { store.close(); }
});

test("repair-edges CLI requires --apply to change a routed database", () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-edge-repair-"));
  const path = join(dir, "memory.sqlite3");
  const store = new SqliteStore(path);
  try {
    const { target, source } = seed(store);
    for (const apply of [false, true]) {
      let output = "";
      const code = runCli(["repair-edges", "--db", path, ...(apply ? ["--apply"] : [])], { stdout: text => { output += text; } });
      assert.equal(code, 0);
      assert.equal(JSON.parse(output).applied, apply);
      assert.equal(store.get(source.key)!.edgesOut[0]!.target, apply ? target.key : target.handle);
    }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
