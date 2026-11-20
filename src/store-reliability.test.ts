import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { buildCell } from "./build.js";
import { SqliteStore } from "./store.js";

test("a failed edge write rolls back the cell, its old edges, and its search entry", () => {
  const store = new SqliteStore();
  try {
    const original = buildCell({ kind: "obs", title: "cobalt original", body: "Before", confidence: 0.8, edges: [{ relation: "supports", target: "evidence" }] }, { key: "record" });
    store.put(original);
    const persisted = store.get(original.key);
    const changed = structuredClone(original);
    changed.title = "zircon replacement";
    changed.edgesOut[0]!.weight = Number.NaN; // SQLite maps NaN to NULL, violating NOT NULL.
    assert.throws(() => store.put(changed));
    assert.deepEqual(store.get(original.key), persisted);
    assert.equal(store.search("cobalt")[0]?.cell.key, original.key);
    assert.equal(store.search("zircon").length, 0);
  } finally { store.close(); }
});

test("a short competing writer is waited out instead of failing with database is locked", async () => {
  const directory = mkdtempSync(join(tmpdir(), "recall-contention-"));
  const path = join(directory, "memory.sqlite3");
  const store = new SqliteStore(path);
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 150);
  `, { eval: true, workerData: path });
  try {
    const exited = once(worker, "exit");
    await once(worker, "message");
    const cell = buildCell({ kind: "obs", title: "survives concurrent writer", body: "Committed", confidence: 0.8 }, { key: "record" });
    assert.doesNotThrow(() => store.put(cell));
    await exited;
    assert.equal(store.get(cell.key)?.title, cell.title);
    const reader = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(reader.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok"); }
    finally { reader.close(); }
  } finally {
    await worker.terminate();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
