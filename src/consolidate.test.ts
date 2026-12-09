// `recall project consolidate` folds graphs that should never have been
// separate (a linked worktree registered as its own project, or, on request,
// a folder registered inside another project) into the project that covers
// them: cells keep their ids, duplicates are skipped, the child registration
// is removed and its database is moved to RECALL_HOME/archive, never deleted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCell } from "./build.js";
import { runCli } from "./cli.js";
import { consolidateProjects } from "./consolidate.js";
import { listProjects, registerProject, type ProjectRecord } from "./routing.js";
import { SqliteStore } from "./store.js";
import type { Cell } from "./types.js";

const NOW = "2026-12-09T12:00:00.000Z";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function fixture() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "recall-consolidate-")));
  const recallHome = join(dir, "recall-home");
  const env: NodeJS.ProcessEnv = { RECALL_HOME: recallHome, HOME: join(dir, "home") };
  mkdirSync(env.HOME!, { recursive: true });
  const registry = join(recallHome, "db", "registry.sqlite3");
  const archive = join(recallHome, "archive");
  const repo = join(dir, "work", "game");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@test.invalid");
  writeFileSync(join(repo, "README.md"), "game\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  let n = 0;
  const worktree = (path: string) => {
    git(repo, "worktree", "add", "-q", "-b", `wt-${n++}`, path);
    return realpathSync.native(path);
  };
  // Registers a child graph directly through the registry table, the way the
  // faulty release did, bypassing today's worktree guard in registerProject.
  const registerRaw = (slug: string, root: string): ProjectRecord => {
    mkdirSync(join(recallHome, "db"), { recursive: true });
    const dbPath = join(recallHome, "db", `${slug}.sqlite3`);
    const db = new DatabaseSync(registry);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS projects (root_path TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, db_path TEXT NOT NULL UNIQUE, description TEXT, created_at TEXT NOT NULL)");
      db.prepare("INSERT INTO projects VALUES(?,?,?,NULL,?)").run(root, slug, dbPath, NOW);
    } finally {
      db.close();
    }
    return listProjects(registry).find(p => p.slug === slug)!;
  };
  const seed = (dbPath: string, cells: Cell[]) => {
    const store = new SqliteStore(dbPath);
    try {
      for (const cell of cells) store.put(cell);
    } finally {
      store.close();
    }
  };
  const read = (dbPath: string) => {
    const store = new SqliteStore(dbPath);
    try {
      return new Map(store.all().map(c => [c.key, c]));
    } finally {
      store.close();
    }
  };
  return { dir, env, registry, archive, recallHome, repo, worktree, registerRaw, seed, read, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const cell = (key: string, title: string, extra: Partial<Parameters<typeof buildCell>[0]> = {}) =>
  buildCell({ kind: "obs", title, body: `${title} body`, confidence: 0.7, ...extra }, { key, now: NOW });

test("dry run lists worktree graphs under their repo project and changes nothing", () => {
  const f = fixture();
  try {
    const parent = registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const inside = f.worktree(join(f.repo, ".claude", "worktrees", "map"));
    const outside = f.worktree(join(f.dir, "elsewhere", "water"));
    const a = f.registerRaw("map", inside);
    const b = f.registerRaw("water", outside);
    f.seed(parent.dbPath, [cell("p1", "parent fact")]);
    f.seed(a.dbPath, [cell("c1", "worktree map fact")]);
    f.seed(b.dbPath, [cell("c2", "worktree water fact")]);
    registerProject({ slug: "unrelated", root: join(f.dir, "other") }, NOW, f.registry);

    const report = consolidateProjects({ registryDb: f.registry, archiveDir: f.archive, now: NOW });
    assert.equal(report.applied, false);
    assert.deepEqual(report.folds.map(x => [x.child.slug, x.parent.slug, x.reason]).sort(), [
      ["map", "game", "linked-worktree"],
      ["water", "game", "linked-worktree"],
    ]);
    assert.equal(report.folds.find(x => x.child.slug === "map")!.cells.merge, 1);
    assert.deepEqual(listProjects(f.registry).map(p => p.slug).sort(), ["game", "map", "unrelated", "water"]);
    assert.deepEqual([...f.read(parent.dbPath).keys()], ["p1"]);
    assert.ok(existsSync(a.dbPath) && existsSync(b.dbPath));
    assert.equal(existsSync(f.archive), false);
  } finally {
    f.cleanup();
  }
});

test("apply merges cells and edges with their ids, skips duplicates, unregisters and archives the child", () => {
  const f = fixture();
  try {
    const parent = registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const wt = f.worktree(join(f.repo, ".claude", "worktrees", "rules"));
    const child = f.registerRaw("rules", wt);
    const shared = cell("shared", "already in the parent");
    f.seed(parent.dbPath, [shared, cell("p1", "parent fact")]);
    const decision = cell("d1", "rules decision", { kind: "dec" });
    const dependent = cell("t1", "rules task", { kind: "tsk", edges: [{ relation: "depends_on", target: "d1" }] });
    const childCopy = { ...cell("shared", "child copy must not overwrite"), key: "shared" };
    const snapshot = { ...cell("drv_memory_health_0123456789abcdef01234567", "Memory health: 0/0/0"), owner: "recall:maintain" };
    f.seed(child.dbPath, [decision, dependent, childCopy, snapshot]);

    const report = consolidateProjects({ registryDb: f.registry, archiveDir: f.archive, apply: true, now: NOW });
    assert.equal(report.applied, true);
    const fold = report.folds[0]!;
    assert.deepEqual(fold.cells, { merge: 2, duplicate: 1, snapshot: 1 });
    assert.equal(fold.edges, 1);

    const merged = f.read(parent.dbPath);
    assert.deepEqual([...merged.keys()].sort(), ["d1", "p1", "shared", "t1"]);
    assert.equal(merged.get("shared")!.title, "already in the parent");
    assert.deepEqual(merged.get("t1")!.edgesOut.map(e => [e.relation, e.target]), [["depends_on", "d1"]]);
    assert.deepEqual(merged.get("d1")!.provenance, decision.provenance);
    assert.equal(merged.has(snapshot.key), false);

    assert.deepEqual(listProjects(f.registry).map(p => p.slug), ["game"]);
    assert.equal(existsSync(child.dbPath), false);
    assert.ok(fold.archivedTo && existsSync(fold.archivedTo), "child database was not archived");
    assert.ok(readdirSync(f.archive).some(name => name.endsWith(".json")), "no consolidation manifest");

    const again = consolidateProjects({ registryDb: f.registry, archiveDir: f.archive, apply: true, now: NOW });
    assert.deepEqual(again.folds, []);
  } finally {
    f.cleanup();
  }
});

test("a folder registered inside another project is held unless nested folds are asked for", () => {
  const f = fixture();
  try {
    const outer = registerProject({ slug: "mission", root: join(f.dir, "mission") }, NOW, f.registry);
    mkdirSync(join(f.dir, "mission", "cleanroom"), { recursive: true });
    const inner = registerProject({ slug: "cleanroom", root: join(f.dir, "mission", "cleanroom") }, NOW, f.registry);
    f.seed(inner.dbPath, [cell("i1", "inner fact")]);

    const held = consolidateProjects({ registryDb: f.registry, archiveDir: f.archive, apply: true, now: NOW });
    assert.deepEqual(held.folds, []);
    assert.deepEqual(held.held.map(x => [x.child.slug, x.parent.slug, x.reason]), [["cleanroom", "mission", "nested-folder"]]);
    assert.equal(listProjects(f.registry).length, 2);

    const folded = consolidateProjects({ registryDb: f.registry, archiveDir: f.archive, apply: true, includeNested: true, now: NOW });
    assert.deepEqual(folded.folds.map(x => x.child.slug), ["cleanroom"]);
    assert.ok(f.read(outer.dbPath).has("i1"));
    assert.deepEqual(listProjects(f.registry).map(p => p.slug), ["mission"]);
  } finally {
    f.cleanup();
  }
});

test("recall project consolidate is a dry run unless --apply is given", () => {
  const f = fixture();
  try {
    registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const wt = f.worktree(join(f.repo, ".claude", "worktrees", "assets"));
    f.registerRaw("assets", wt);
    const run = (argv: string[]) => {
      let stdout = "";
      const code = runCli(argv, { cwd: f.dir, env: f.env, stdout: t => { stdout += t; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };
    const dry = run(["project", "consolidate"]);
    assert.equal(dry.code, 0);
    assert.equal(dry.json.applied, false);
    assert.equal(dry.json.folds.length, 1);
    assert.equal(listProjects(f.registry).length, 2);
    const applied = run(["project", "consolidate", "--apply"]);
    assert.equal(applied.json.applied, true);
    assert.deepEqual(listProjects(f.registry).map(p => p.slug), ["game"]);
  } finally {
    f.cleanup();
  }
});

test("semantic vectors and hyperedges travel with folded cells; chained folds land in the top project", () => {
  const f = fixture();
  try {
    const parent = registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const wt = f.worktree(join(f.repo, ".claude", "worktrees", "chain"));
    const child = f.registerRaw("chain", wt);
    mkdirSync(join(wt, "tools"), { recursive: true });
    const grandchild = f.registerRaw("tools", join(wt, "tools"));
    f.seed(parent.dbPath, [cell("p1", "parent fact")]);
    f.seed(child.dbPath, [cell("c1", "chain fact"), cell("c2", "chain fact two")]);
    f.seed(grandchild.dbPath, [cell("g1", "tools fact")]);
    const store = new SqliteStore(child.dbPath);
    store.putSemanticVector({ nodeId: "c1", backend: "hash", dims: 3, vector: [1, 0, 0], indexedAt: NOW });
    store.putHyperedge({ id: "h1", kind: "bundle", title: "chain bundle", members: [{ key: "c1", role: "a", ordinal: 0 }, { key: "c2", role: "b", ordinal: 1 }], metadata: {}, createdAt: NOW });
    store.close();

    const report = consolidateProjects({ registryDb: f.registry, archiveDir: f.archive, apply: true, includeNested: true, now: NOW });
    assert.deepEqual(report.folds.map(x => [x.child.slug, x.parent.slug]).sort(), [["chain", "game"], ["tools", "game"]]);
    const merged = new SqliteStore(parent.dbPath);
    try {
      assert.deepEqual(merged.all().map(c => c.key).sort(), ["c1", "c2", "g1", "p1"]);
      assert.deepEqual(merged.getSemanticVector("c1")?.vector, [1, 0, 0]);
      assert.equal(merged.getHyperedge("h1")?.members.length, 2);
    } finally {
      merged.close();
    }
    assert.deepEqual(listProjects(f.registry).map(p => p.slug), ["game"]);
  } finally {
    f.cleanup();
  }
});

test("a dry run never creates a missing parent database", () => {
  const f = fixture();
  try {
    const parent = registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const wt = f.worktree(join(f.repo, ".claude", "worktrees", "probe"));
    const child = f.registerRaw("probe", wt);
    f.seed(child.dbPath, [cell("c1", "probe fact")]);
    const report = consolidateProjects({ registryDb: f.registry, archiveDir: f.archive, now: NOW });
    assert.equal(report.folds[0]!.cells.merge, 1);
    assert.equal(existsSync(parent.dbPath), false);
  } finally {
    f.cleanup();
  }
});
