// Standing programs run outside the model loop and write a witness cell per
// trip. Those witnesses must be attributed to the program, and repeated runs
// of one program must not crowd authored memory out of a compiled packet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCell } from "./build.js";
import { compile, compileContext } from "./compile.js";
import { runProgramCell } from "./programs.js";
import { SqliteStore } from "./store.js";
import type { Cell } from "./types.js";

const BASE = Date.parse("2026-11-19T00:00:00.000Z");
const at = (minute: number) => new Date(BASE + minute * 60_000).toISOString();

interface Watch {
  program: Cell;
  watched: Cell;
}

// A watch program over one cell. Topics carry the query vocabulary into every
// witness, the same way a real program's tags do.
function addWatch(store: SqliteStore, id: string, title: string, topics: string[]): Watch {
  const watched = buildCell(
    { kind: "obs", title: `${title} reading`, body: "current reading", confidence: 0.9, topics },
    { key: `aaaaaaaa-0000-0000-0000-${id.padStart(12, "0")}`, now: at(0) },
  );
  const program = buildCell(
    {
      kind: "prg",
      title,
      body: `watch ${title}`,
      confidence: 0.9,
      topics,
      props: {
        program: {
          schemaVersion: "recall.program.v1",
          operation: "watch",
          target: { keys: [watched.key] },
          params: { delta: 0.1 },
        },
      },
    },
    { key: `cccccccc-0000-0000-0000-${id.padStart(12, "0")}`, now: at(0) },
  );
  store.put(watched);
  store.put(program);
  runProgramCell(store, program.key, at(0), { derive: true }); // baseline, no trip
  return { program, watched };
}

// Move the watched value to a new level on every run so each run trips and
// derives a distinct witness. Identical trips share a content key and
// deduplicate, which would hide the crowding this file is about.
function trip(store: SqliteStore, watch: Watch, runs: number, startMinute: number): Cell[] {
  const witnesses: Cell[] = [];
  for (let i = 0; i < runs; i++) {
    const current = store.get(watch.watched.key)!;
    const effective = (i % 2 === 0 ? 0.1 : 0.6) + i * 0.02;
    store.put({ ...current, scores: { ...current.scores, effective } });
    const result = runProgramCell(store, watch.program.key, at(startMinute + i), { derive: true });
    assert.equal(result.derived?.accepted, true, "setup: run did not derive a witness");
    assert.equal(result.derived?.duplicateOf, undefined, "setup: witness deduplicated");
    witnesses.push(result.derived!.cell!);
  }
  return witnesses;
}

function witnessProgram(cell: Cell): string | undefined {
  if (!cell.owner.startsWith("program:")) return undefined;
  return cell.edgesOut.find(edge => edge.relation === "derived_from")?.target;
}

test("a program run witness is attributed to the program, not to an LLM", () => {
  const store = new SqliteStore(":memory:");
  try {
    const watch = addWatch(store, "1", "Disk storage monitor", ["storage", "disk"]);
    const [witness] = trip(store, watch, 1, 1);
    assert.equal(witness!.provenance.origin, "program");
    assert.equal(witness!.provenance.producedBy, `program:${watch.program.handle}`);
  } finally {
    store.close();
  }
});

test("compile keeps only the newest witness of a program and still fills the packet", () => {
  const store = new SqliteStore(":memory:");
  try {
    const watch = addWatch(store, "1", "Disk storage monitor", ["storage", "disk"]);
    const witnesses = trip(store, watch, 12, 1);
    for (let i = 0; i < 4; i++) {
      store.put(buildCell(
        {
          kind: "dec",
          // Query words only in the body, so every witness (title and tag
          // matches) outranks these: the crowding case seen in a live store.
          title: `Scratch policy ${i}`,
          body: "authored decision about disk storage and the monitor",
          confidence: 0.8,
        },
        { key: `dddddddd-0000-0000-0000-00000000000${i}`, now: at(0) },
      ));
    }

    // "watch tripped" appears only in witness titles, so the three best raw
    // hits are all witnesses: collapsing leaves one, and the packet fills only
    // if compile fetches further down.
    const result = compile(store, "watch tripped disk storage monitor", { limit: 3 });

    const fromProgram = result.hits.filter(hit => witnessProgram(hit.cell) === watch.program.key);
    assert.ok(fromProgram.length <= 1, `packet holds ${fromProgram.length} witnesses of one program`);
    if (fromProgram.length === 1) {
      assert.equal(fromProgram[0]!.cell.key, witnesses.at(-1)!.key, "kept witness is not the newest run");
    }
    assert.equal(result.hits.length, 3, "collapsing left the packet short although more matches exist");
  } finally {
    store.close();
  }
});

test("compileContext reports how many repeated witnesses it collapsed", () => {
  const store = new SqliteStore(":memory:");
  try {
    const watch = addWatch(store, "1", "Disk storage monitor", ["storage", "disk"]);
    trip(store, watch, 6, 1);

    const packet = compileContext(store, "disk storage monitor", { includeHealth: false }, new Date(at(60)));

    const witnessLines = packet.relevantMemory.filter(line => line.includes("drv_program_run_"));
    assert.equal(witnessLines.length, 1, "relevant_memory lists repeated runs of one program");
    assert.ok(
      packet.compilerState.some(line => /program_witnesses=collapsed:5\b/.test(line)),
      `compiler_state does not account for the collapsed runs: ${packet.compilerState.join(" | ")}`,
    );
  } finally {
    store.close();
  }
});

test("a superseded run is never chosen as a program's current read", () => {
  const store = new SqliteStore(":memory:");
  try {
    const watch = addWatch(store, "1", "Disk storage monitor", ["storage", "disk"]);
    const witnesses = trip(store, watch, 4, 1);
    const retired = witnesses.at(-1)!;
    store.put({ ...store.get(retired.key)!, status: "superseded" });

    const result = compile(store, "watch tripped disk storage monitor", { limit: 10 });

    const kept = result.hits.filter(hit => witnessProgram(hit.cell) === watch.program.key);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.cell.key, witnesses.at(-2)!.key, "an inactive run was surfaced as current");
  } finally {
    store.close();
  }
});

test("naming the program does not bring an older run back through the recent-subject route", () => {
  const store = new SqliteStore(":memory:");
  try {
    const watch = addWatch(store, "1", "Disk storage monitor", ["storage", "disk"]);
    const witnesses = trip(store, watch, 5, 1);

    // Witnesses carry the program handle as an entity, so a query that names
    // the handle makes every run eligible for the two recent-subject slots.
    const query = `${watch.program.handle} disk storage monitor`;
    const result = compile(store, query, { limit: 10 });
    const packet = compileContext(store, query, { includeHealth: false }, new Date(at(60)));

    const kept = result.hits.filter(hit => witnessProgram(hit.cell) === watch.program.key);
    assert.equal(kept.length, 1, "compile repeats a program's runs when the program is named");
    assert.equal(kept[0]!.cell.key, witnesses.at(-1)!.key);
    assert.equal(
      packet.relevantMemory.filter(line => line.includes("drv_program_run_")).length,
      1,
      "compileContext repeats a program's runs when the program is named",
    );
  } finally {
    store.close();
  }
});

test("witnesses of different programs are each kept", () => {
  const store = new SqliteStore(":memory:");
  try {
    const disk = addWatch(store, "1", "Disk storage monitor", ["storage", "disk"]);
    const cache = addWatch(store, "2", "Cache storage monitor", ["storage", "disk"]);
    trip(store, disk, 3, 1);
    trip(store, cache, 3, 10);

    const result = compile(store, "disk storage monitor", { limit: 10 });

    const programs = result.hits.map(hit => witnessProgram(hit.cell)).filter(Boolean);
    assert.deepEqual(new Set(programs), new Set([disk.program.key, cache.program.key]));
    assert.equal(programs.length, 2);
  } finally {
    store.close();
  }
});

// Generated stores: for any number of programs and runs, a compiled packet
// holds at most one witness per program, and it is the newest matching run.
test("property: a compiled packet never repeats a program's witness", () => {
  let seed = 0x0badcafe;
  const rand = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 0x1_0000_0000;
  };
  for (let round = 0; round < 25; round++) {
    const store = new SqliteStore(":memory:");
    try {
      const newest = new Map<string, string>();
      const programCount = 1 + Math.floor(rand() * 3);
      let minute = 1;
      for (let p = 0; p < programCount; p++) {
        const watch = addWatch(store, String(p + 1), `Storage monitor ${p}`, ["storage", "disk"]);
        const runs = Math.floor(rand() * 9);
        const witnesses = trip(store, watch, runs, minute);
        minute += runs + 1;
        if (witnesses.length > 0) newest.set(watch.program.key, witnesses.at(-1)!.key);
      }
      const limit = 1 + Math.floor(rand() * 10);

      const result = compile(store, "disk storage monitor", { limit });

      const seen = new Map<string, string>();
      for (const hit of result.hits) {
        const program = witnessProgram(hit.cell);
        if (!program) continue;
        assert.equal(seen.has(program), false, `round ${round}: program witness repeated`);
        seen.set(program, hit.cell.key);
      }
      for (const [program, key] of seen) {
        assert.equal(key, newest.get(program), `round ${round}: kept witness is not the newest`);
      }
      assert.ok(result.hits.length <= limit);
    } finally {
      store.close();
    }
  }
});
