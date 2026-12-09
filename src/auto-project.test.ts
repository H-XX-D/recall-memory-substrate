// A session's working folder becomes its own project graph without
// `recall project init`. Folders that would capture unrelated work through
// ancestor routing (home, its ancestors, volume roots, temp roots, Recall's own
// home) stay on the home graph, and plain CLI commands never register.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli } from "./cli.js";
import { autoProjectExclusion, ensureProjectForCwd, listProjects, registerProject } from "./routing.js";

function fixture() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "recall-auto-project-")));
  const recallHome = join(dir, "recall-home");
  const fakeHome = join(dir, "users", "someone");
  mkdirSync(fakeHome, { recursive: true });
  const env: NodeJS.ProcessEnv = { RECALL_HOME: recallHome, HOME: fakeHome };
  const registry = join(recallHome, "db", "registry.sqlite3");
  const home = join(recallHome, "db", "home.sqlite3");
  const mk = (...parts: string[]) => {
    const p = join(dir, ...parts);
    mkdirSync(p, { recursive: true });
    return p;
  };
  return { dir, env, registry, home, fakeHome, recallHome, mk, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const NOW = "2026-12-08T12:00:00.000Z";

test("an unregistered session folder becomes its own project graph", () => {
  const f = fixture();
  try {
    const folder = f.mk("work", "my-game");
    const route = ensureProjectForCwd(folder, f.env, f.registry, f.home, NOW);
    assert.equal(route.scope, "project");
    assert.equal(route.autoRegistered, true);
    assert.equal(route.project?.rootPath, folder);
    assert.equal(route.project?.slug, "my-game");
    assert.equal(route.dbPath, join(f.recallHome, "db", "my-game.sqlite3"));
    assert.deepEqual(listProjects(f.registry).map(p => p.rootPath), [folder]);
  } finally {
    f.cleanup();
  }
});

test("ensuring the same folder twice registers it once", () => {
  const f = fixture();
  try {
    const folder = f.mk("work", "app");
    const first = ensureProjectForCwd(folder, f.env, f.registry, f.home, NOW);
    const second = ensureProjectForCwd(folder, f.env, f.registry, f.home, NOW);
    assert.equal(second.autoRegistered, false);
    assert.equal(second.dbPath, first.dbPath);
    assert.equal(listProjects(f.registry).length, 1);
  } finally {
    f.cleanup();
  }
});

test("a folder inside a registered project uses that project instead of registering", () => {
  const f = fixture();
  try {
    const root = f.mk("work", "repo");
    const existing = registerProject({ slug: "repo", root }, NOW, f.registry);
    const nested = f.mk("work", "repo", "packages", "core");
    const route = ensureProjectForCwd(nested, f.env, f.registry, f.home, NOW);
    assert.equal(route.autoRegistered, false);
    assert.equal(route.dbPath, existing.dbPath);
    assert.equal(listProjects(f.registry).length, 1);
  } finally {
    f.cleanup();
  }
});

test("two folders with the same name get distinct graphs", () => {
  const f = fixture();
  try {
    const a = ensureProjectForCwd(f.mk("one", "app"), f.env, f.registry, f.home, NOW);
    const b = ensureProjectForCwd(f.mk("two", "app"), f.env, f.registry, f.home, NOW);
    assert.notEqual(a.dbPath, b.dbPath);
    assert.notEqual(a.project?.slug, b.project?.slug);
    assert.equal(listProjects(f.registry).length, 2);
  } finally {
    f.cleanup();
  }
});

test("folders that would capture unrelated work through ancestor routing stay on home", () => {
  const f = fixture();
  try {
    const cases: Array<[string, string]> = [
      [f.fakeHome, "home folder"],
      [dirname(f.fakeHome), "ancestor of home folder"],
      ["/", "filesystem root"],
      [f.mk("recall-home", "db"), "inside Recall home"],
      [realpathSync.native(tmpdir()), "temp root"],
    ];
    for (const [folder, reason] of cases) {
      assert.equal(autoProjectExclusion(folder, f.env), reason, folder);
      const route = ensureProjectForCwd(folder, f.env, f.registry, f.home, NOW);
      assert.equal(route.scope, "home", folder);
      assert.equal(route.autoRegistered, false, folder);
    }
    assert.equal(listProjects(f.registry).length, 0);
  } finally {
    f.cleanup();
  }
});

// /Volumes is the macOS mount point; Windows drive roots are the filesystem-root case.
test("a mounted volume root is excluded, a folder on the volume is not", { skip: process.platform === "win32" }, () => {
  assert.equal(autoProjectExclusion("/Volumes/Some Drive", { HOME: "/Users/x" }), "volume root");
  assert.notEqual(autoProjectExclusion("/Volumes/Some Drive/project", { HOME: "/Users/x" }), "volume root");
});

test("missing folders and files are not registered", () => {
  const f = fixture();
  try {
    const file = join(f.mk("work"), "notes.txt");
    writeFileSync(file, "x");
    for (const target of [join(f.dir, "does-not-exist"), file]) {
      assert.equal(autoProjectExclusion(target, f.env), "not a directory", target);
      assert.equal(ensureProjectForCwd(target, f.env, f.registry, f.home, NOW).scope, "home", target);
    }
    assert.equal(listProjects(f.registry).length, 0);
  } finally {
    f.cleanup();
  }
});

test("RECALL_AUTO_PROJECT=0 turns auto-registration off", () => {
  const f = fixture();
  try {
    const env = { ...f.env, RECALL_AUTO_PROJECT: "0" };
    const route = ensureProjectForCwd(f.mk("work", "app"), env, f.registry, f.home, NOW);
    assert.equal(route.scope, "home");
    assert.equal(listProjects(f.registry).length, 0);
  } finally {
    f.cleanup();
  }
});

test("an explicit RECALL_DB wins and registers nothing", () => {
  const f = fixture();
  try {
    const env = { ...f.env, RECALL_DB: join(f.dir, "pinned.sqlite3") };
    const route = ensureProjectForCwd(f.mk("work", "app"), env, f.registry, f.home, NOW);
    assert.equal(route.scope, "explicit");
    assert.equal(route.dbPath, env.RECALL_DB);
    assert.equal(listProjects(f.registry).length, 0);
  } finally {
    f.cleanup();
  }
});

// Seeded generator so a failure reproduces from the printed seed.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0) / 2 ** 32);
}

test("property: every folder under a registered root routes to it; each new sibling adds exactly one graph", () => {
  for (const seed of [1, 7, 42, 1337, 2026]) {
    const f = fixture();
    try {
      const rand = rng(seed);
      const name = () => ["src", "app", "lib", "a b", "x.y", "deep", "Ünï"][Math.floor(rand() * 7)]!;
      const root = f.mk("ws", "root");
      const rootRoute = ensureProjectForCwd(root, f.env, f.registry, f.home, NOW);
      for (let i = 0; i < 15; i++) {
        const depth = 1 + Math.floor(rand() * 4);
        const nested = f.mk("ws", "root", ...Array.from({ length: depth }, name));
        const route = ensureProjectForCwd(nested, f.env, f.registry, f.home, NOW);
        assert.equal(route.dbPath, rootRoute.dbPath, `seed ${seed}: ${nested}`);
      }
      assert.equal(listProjects(f.registry).length, 1, `seed ${seed}`);
      const siblings = new Set<string>();
      for (let i = 0; i < 6; i++) siblings.add(f.mk("ws", `sib-${name()}-${Math.floor(rand() * 3)}`));
      for (const sibling of siblings) ensureProjectForCwd(sibling, f.env, f.registry, f.home, NOW);
      for (const sibling of siblings) ensureProjectForCwd(sibling, f.env, f.registry, f.home, NOW);
      assert.equal(listProjects(f.registry).length, 1 + siblings.size, `seed ${seed}`);
      const dbs = listProjects(f.registry).map(p => p.dbPath);
      assert.equal(new Set(dbs).size, dbs.length, `seed ${seed}: graphs share a database`);
    } finally {
      f.cleanup();
    }
  }
});

function cli(argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  let stdout = "";
  const code = runCli(argv, { cwd, env, stdout: t => { stdout += t; }, stderr: () => {} });
  return { code, json: stdout ? JSON.parse(stdout) : undefined };
}

test("recall project ensure registers the folder and reports it", () => {
  const f = fixture();
  try {
    const folder = f.mk("work", "tool");
    const out = cli(["project", "ensure"], folder, f.env);
    assert.equal(out.code, 0);
    assert.equal(out.json.scope, "project");
    assert.equal(out.json.autoRegistered, true);
    assert.equal(out.json.slug, "tool");
    const where = cli(["where"], join(folder), f.env);
    assert.equal(where.json.slug, "tool");
  } finally {
    f.cleanup();
  }
});

test("recall project ensure --root registers the named folder, not the cwd", () => {
  const f = fixture();
  try {
    const folder = f.mk("work", "named");
    const out = cli(["project", "ensure", "--root", folder], f.mk("elsewhere"), f.env);
    assert.equal(out.json.slug, "named");
    assert.deepEqual(listProjects(f.registry).map(p => p.rootPath), [folder]);
  } finally {
    f.cleanup();
  }
});

test("ordinary CLI commands in an unregistered folder do not register it", () => {
  const f = fixture();
  try {
    const folder = f.mk("work", "scratch");
    for (const argv of [["where"], ["status"], ["search", "anything"]]) cli(argv, folder, f.env);
    assert.equal(listProjects(f.registry).length, 0);
  } finally {
    f.cleanup();
  }
});

test("the MCP server started in an unregistered session folder registers it", () => {
  const f = fixture();
  try {
    const folder = f.mk("work", "session-folder");
    const entry = join(import.meta.dirname, "mcp-cli.ts");
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall_status", arguments: {} } };
    const env = { ...process.env, ...f.env } as NodeJS.ProcessEnv;
    delete env.RECALL_DB;
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", import.meta.resolve("tsx"), entry], {
      cwd: folder, env, input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 30_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(listProjects(f.registry).map(p => p.rootPath), [folder]);
  } finally {
    f.cleanup();
  }
});

test("a session folder inside a git repository registers the repository root", () => {
  const f = fixture();
  try {
    const repo = f.mk("work", "team-repo");
    const r = spawnSync("git", ["init", "-q", repo], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const sub = f.mk("work", "team-repo", "services", "api");
    const route = ensureProjectForCwd(sub, f.env, f.registry, f.home, NOW);
    assert.equal(route.autoRegistered, true);
    assert.equal(route.project?.rootPath, repo);
    assert.equal(route.project?.slug, "team-repo");
  } finally {
    f.cleanup();
  }
});
