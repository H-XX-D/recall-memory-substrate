// Registry hygiene: dead registrations must not cost reads, must not be
// materialized into empty databases by maintenance, and must be removable
// without ever touching a registration that still has data or a live root.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.js";
import { buildCell } from "./build.js";
import { maintainAll } from "./maintain.js";
import { listProjects, pruneProjects, registerProject, whereProject } from "./routing.js";
import { SqliteStore } from "./store.js";

const NOW = new Date("2026-11-19T12:00:00.000Z");

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "recall-hygiene-"));
}

function capture(argv: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  let stdout = "";
  let stderr = "";
  const code = runCli(argv, {
    ...options,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  });
  return { code, stdout, stderr };
}

function seedDb(path: string, title: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const store = new SqliteStore(path);
  try {
    store.put(buildCell(
      { kind: "obs", title, body: `${title} body`, confidence: 0.7 },
      { key: `seed-${title.replace(/\W+/g, "-")}`, now: NOW.toISOString() },
    ));
  } finally {
    store.close();
  }
}

interface Fixture {
  tmp: string;
  recallHome: string;
  registry: string;
  env: NodeJS.ProcessEnv;
  volumes: string;
}

function fixture(): Fixture {
  const tmp = tempDir();
  const recallHome = join(tmp, "recall-home");
  return {
    tmp,
    recallHome,
    registry: join(recallHome, "db", "registry.sqlite3"),
    env: { RECALL_HOME: recallHome } as NodeJS.ProcessEnv,
    volumes: join(tmp, "Volumes"),
  };
}

test("maintainAll never creates a database for a registration that has none", () => {
  const f = fixture();
  try {
    const liveRoot = join(f.tmp, "live");
    mkdirSync(liveRoot, { recursive: true });
    const live = registerProject({ root: liveRoot }, NOW.toISOString(), f.registry);
    seedDb(live.dbPath, "live project");
    const dead = registerProject({ root: join(f.tmp, "gone") }, NOW.toISOString(), f.registry);
    assert.equal(existsSync(dead.dbPath), false);

    const results = maintainAll(f.env, NOW);

    assert.equal(existsSync(dead.dbPath), false, "maintenance materialized an empty database");
    const deadResult = results.find(r => r.graph === dead.slug);
    assert.ok(deadResult && "skipped" in deadResult, "dead registration was not reported as skipped");
    const liveResult = results.find(r => r.graph === live.slug);
    assert.ok(liveResult && "reindexed" in liveResult, "live project was not maintained");
    assert.ok(results.some(r => r.graph === "home" && "reindexed" in r), "home was not maintained");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("pruneProjects reports dead registrations without removing them unless applied", () => {
  const f = fixture();
  try {
    registerProject({ root: join(f.tmp, "gone") }, NOW.toISOString(), f.registry);

    const dry = pruneProjects({ registryDb: f.registry });
    assert.equal(dry.applied, false);
    assert.deepEqual(dry.pruned.map(p => p.slug), ["gone"]);
    assert.equal(listProjects(f.registry).length, 1, "a dry run changed the registry");

    const applied = pruneProjects({ registryDb: f.registry, apply: true });
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.pruned.map(p => p.slug), ["gone"]);
    assert.deepEqual(listProjects(f.registry), []);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("pruneProjects keeps anything that still has data, a live root, or an unmounted volume", () => {
  const f = fixture();
  try {
    // Root deleted, database still holds memory: the data is the asset.
    const orphan = registerProject({ root: join(f.tmp, "moved") }, NOW.toISOString(), f.registry);
    seedDb(orphan.dbPath, "orphaned memory");
    // Root present, never written: a registered project the user may still use.
    const idleRoot = join(f.tmp, "idle");
    mkdirSync(idleRoot, { recursive: true });
    registerProject({ root: idleRoot }, NOW.toISOString(), f.registry);
    // Root on a volume that is not mounted: absence proves nothing.
    mkdirSync(f.volumes, { recursive: true });
    registerProject({ root: join(f.volumes, "Unplugged", "proj") }, NOW.toISOString(), f.registry);
    // Database on a volume that is not mounted: same reasoning.
    registerProject(
      { root: join(f.tmp, "gone-db-away"), dbPath: join(f.volumes, "Unplugged", "db", "x.sqlite3") },
      NOW.toISOString(),
      f.registry,
    );
    // Genuinely dead.
    registerProject({ root: join(f.tmp, "gone") }, NOW.toISOString(), f.registry);

    const result = pruneProjects({ registryDb: f.registry, apply: true, volumesRoot: f.volumes });

    assert.deepEqual(result.pruned.map(p => p.slug), ["gone"]);
    assert.deepEqual(result.orphaned.map(p => p.slug), ["moved"]);
    assert.deepEqual(result.unreachable.map(p => p.slug).sort(), ["gone-db-away", "proj"]);
    assert.deepEqual(
      listProjects(f.registry).map(p => p.slug).sort(),
      ["gone-db-away", "idle", "moved", "proj"],
    );
    assert.equal(existsSync(orphan.dbPath), true, "prune deleted a database");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

// Generated registries: prune must be safe and idempotent for every mix of
// root/database presence, and must not change routing for survivors.
test("property: prune removes exactly the registrations with no root and no database", () => {
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  for (let round = 0; round < 40; round++) {
    const f = fixture();
    try {
      const count = 1 + Math.floor(rand() * 8);
      const expectDead = new Set<string>();
      const survivors: Array<{ slug: string; root: string; hasRoot: boolean }> = [];
      for (let i = 0; i < count; i++) {
        const hasRoot = rand() < 0.5;
        const hasDb = rand() < 0.5;
        const root = join(f.tmp, `p${round}-${i}`);
        if (hasRoot) mkdirSync(root, { recursive: true });
        const record = registerProject({ root }, NOW.toISOString(), f.registry);
        if (hasDb) seedDb(record.dbPath, `cell ${round} ${i}`);
        if (!hasRoot && !hasDb) expectDead.add(record.slug);
        else survivors.push({ slug: record.slug, root, hasRoot });
      }
      const filesBefore = readdirSync(join(f.recallHome, "db")).sort();

      const first = pruneProjects({ registryDb: f.registry, apply: true });

      assert.deepEqual(new Set(first.pruned.map(p => p.slug)), expectDead);
      assert.deepEqual(
        listProjects(f.registry).map(p => p.slug).sort(),
        survivors.map(s => s.slug).sort(),
      );
      assert.deepEqual(readdirSync(join(f.recallHome, "db")).sort(), filesBefore, "prune changed files on disk");
      for (const s of survivors) {
        if (!s.hasRoot) continue;
        assert.equal(whereProject(s.root, f.env, f.registry).project?.slug, s.slug);
      }
      const second = pruneProjects({ registryDb: f.registry, apply: true });
      assert.deepEqual(second.pruned, [], "prune is not idempotent");
    } finally {
      rmSync(f.tmp, { recursive: true, force: true });
    }
  }
});

test("project prune is a dry run by default and removes dead registrations with --apply", () => {
  const f = fixture();
  try {
    registerProject({ root: join(f.tmp, "gone") }, NOW.toISOString(), f.registry);

    const dry = capture(["project", "prune"], { cwd: f.tmp, env: f.env });
    assert.equal(dry.code, 0);
    const dryJson = JSON.parse(dry.stdout);
    assert.equal(dryJson.applied, false);
    assert.equal(dryJson.pruned.length, 1);
    assert.equal(JSON.parse(capture(["project", "list"], { cwd: f.tmp, env: f.env }).stdout).projects.length, 1);

    const applied = capture(["project", "prune", "--apply"], { cwd: f.tmp, env: f.env });
    assert.equal(applied.code, 0);
    assert.equal(JSON.parse(applied.stdout).applied, true);
    assert.equal(JSON.parse(capture(["project", "list"], { cwd: f.tmp, env: f.env }).stdout).projects.length, 0);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("where counts only graphs that exist and names the dead registrations", () => {
  const f = fixture();
  try {
    const liveRoot = join(f.tmp, "live");
    mkdirSync(liveRoot, { recursive: true });
    const live = registerProject({ root: liveRoot }, NOW.toISOString(), f.registry);
    seedDb(live.dbPath, "live project");
    seedDb(join(f.recallHome, "db", "home.sqlite3"), "home cell");
    registerProject({ root: join(f.tmp, "gone-a") }, NOW.toISOString(), f.registry);
    registerProject({ root: join(f.tmp, "gone-b") }, NOW.toISOString(), f.registry);

    const where = JSON.parse(capture(["where"], { cwd: f.tmp, env: f.env }).stdout);

    assert.equal(where.scope, "home");
    assert.equal(where.unionMembers, 2, "union count includes graphs with no database");
    assert.deepEqual(where.locals.sort(), ["home", "live"]);
    assert.equal(where.deadRegistrations, 2);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});
