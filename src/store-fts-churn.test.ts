// A maintenance tick re-scores every cell and writes it back. The searchable
// text does not change, so the full-text index must not be rewritten: doing so
// grew a live 30 MB graph's index by about 11 MB per pass. Skipping the
// rewrite must never leave search stale when the text does change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCell } from "./build.js";
import { SqliteStore } from "./store.js";
import type { Cell } from "./types.js";

const NOW = "2026-11-19T12:00:00.000Z";

function ftsIndexBytes(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT COALESCE(SUM(LENGTH(block)), 0) AS bytes FROM cells_fts_data").get() as { bytes: number };
    return row.bytes;
  } finally {
    db.close();
  }
}

function cell(i: number, title: string, body: string, topics: string[] = []): Cell {
  return buildCell(
    { kind: "obs", title, body, confidence: 0.8, topics },
    { key: `aaaaaaaa-0000-0000-0000-${String(i).padStart(12, "0")}`, now: NOW },
  );
}

const rescore = (c: Cell, effective: number): Cell => ({ ...c, scores: { ...c.scores, effective, currency: effective } });

test("re-scoring cells without changing their text does not grow the full-text index", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "recall-fts-"));
  const path = join(tmp, "store.sqlite3");
  const store = new SqliteStore(path);
  try {
    // Early Node 22 builds ship SQLite without FTS5; the LIKE fallback has no
    // full-text index to grow, so this size check only applies to fts5.
    if (store.lexicalBackend() !== "fts5-bm25") {
      t.skip("SQLite has no FTS5 here; lexical backend is the LIKE fallback");
      return;
    }
    const cells = Array.from({ length: 150 }, (_, i) =>
      cell(i, `Observation ${i} about telemetry downlink`, `body text ${i} `.repeat(40)));
    for (const c of cells) store.put(c);
    const before = ftsIndexBytes(path);
    assert.ok(before > 0, "setup: nothing was indexed");

    for (let pass = 1; pass <= 5; pass++) {
      for (const c of cells) store.put(rescore(store.get(c.key)!, 0.9 - pass * 0.05));
    }

    assert.equal(ftsIndexBytes(path), before, "score-only writes rewrote the full-text index");
    assert.equal(store.get(cells[0]!.key)!.scores.effective, 0.9 - 5 * 0.05, "the score write itself was lost");
    assert.equal(store.search("telemetry downlink", { limit: 200 }).length, 150);
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("changing any searchable field updates search, and the old text stops matching", () => {
  const store = new SqliteStore(":memory:");
  try {
    // Each field starts with a word no other field contains, so "old text
    // stops matching" is about that field alone.
    const original: Cell = {
      ...cell(1, "zephyrtitle calibration", "quuxbody drift", ["xyzzytopic"]),
      summary: "plughsummary note",
    };
    store.put(original);
    store.put(rescore(original, 0.5)); // a skipped index write must not block later ones
    for (const word of ["zephyrtitle", "quuxbody", "plughsummary", "xyzzytopic"]) {
      assert.equal(store.search(word).length, 1, `setup: ${word} is not searchable`);
    }

    const edits: Array<[string, Partial<Cell>, string, string]> = [
      ["title", { title: "reactionwheel calibration" }, "reactionwheel", "zephyrtitle"],
      ["body", { body: "momentumbudget saturation" }, "momentumbudget", "quuxbody"],
      ["summary", { summary: "desatburn scheduled" }, "desatburn", "plughsummary"],
      ["tags", { tags: { topics: ["propulsiontopic"], entities: [] } }, "propulsiontopic", "xyzzytopic"],
      ["handle", { handle: "obs_newhandlex" }, "newhandlex", original.handle.split("_")[1]!],
    ];
    let current = store.get(original.key)!;
    for (const [field, change, finds, gone] of edits) {
      current = { ...current, ...change };
      store.put(current);
      assert.equal(store.search(finds).length, 1, `${field} edit is not searchable`);
      assert.equal(store.search(gone).length, 0, `stale ${field} text still matches`);
    }
  } finally {
    store.close();
  }
});

// Generated write sequences: after any mix of text edits and score-only
// writes, search must answer exactly as a store built fresh from the final
// cells does. This is the invariant the skipped index write could break.
test("property: incremental writes leave search identical to a fresh rebuild", () => {
  let seed = 0x13572468;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  const words = ["orbit", "thermal", "radio", "gimbal", "battery", "antenna", "thruster", "sensor"];
  const pick = () => words[Math.floor(rand() * words.length)]!;
  for (let round = 0; round < 30; round++) {
    const store = new SqliteStore(":memory:");
    const fresh = new SqliteStore(":memory:");
    try {
      const final = new Map<string, Cell>();
      const count = 2 + Math.floor(rand() * 6);
      for (let i = 0; i < count; i++) {
        const c = cell(i, `${pick()} ${pick()}`, `${pick()} ${pick()} ${pick()}`, [pick()]);
        store.put(c);
        final.set(c.key, c);
      }
      for (let step = 0; step < 25; step++) {
        const keys = [...final.keys()];
        const current = final.get(keys[Math.floor(rand() * keys.length)]!)!;
        const roll = rand();
        const next: Cell = roll < 0.5
          ? rescore(current, Math.round(rand() * 100) / 100)
          : roll < 0.7
            ? { ...current, title: `${pick()} ${pick()}` }
            : roll < 0.85
              ? { ...current, body: `${pick()} ${pick()}` }
              : { ...current, tags: { topics: [pick()], entities: [] } };
        store.put(next);
        final.set(next.key, next);
      }
      for (const c of final.values()) fresh.put(c);
      for (const word of words) {
        const got = store.search(word, { limit: 50 }).map(h => h.cell.key).sort();
        const want = fresh.search(word, { limit: 50 }).map(h => h.cell.key).sort();
        assert.deepEqual(got, want, `round ${round}: search for "${word}" diverged from a fresh index`);
      }
    } finally {
      store.close();
      fresh.close();
    }
  }
});
