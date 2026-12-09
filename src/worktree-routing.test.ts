// Every session on a project shares that project's one graph. A git linked
// worktree (`git worktree add`, used by parallel agent sessions) belongs to
// its main repository: it routes to the repository's project wherever the
// worktree folder lives, and it never becomes a project of its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.js";
import { McpGraphRouter } from "./mcp-routing.js";
import { ensureProjectForCwd, gitWorktreeInfo, listProjects, registerProject, whereProject } from "./routing.js";
import { SqliteStore } from "./store.js";

const NOW = "2026-12-09T12:00:00.000Z";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function fixture() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "recall-worktree-")));
  const recallHome = join(dir, "recall-home");
  const fakeHome = join(dir, "users", "someone");
  mkdirSync(fakeHome, { recursive: true });
  const env: NodeJS.ProcessEnv = { RECALL_HOME: recallHome, HOME: fakeHome };
  const registry = join(recallHome, "db", "registry.sqlite3");
  const home = join(recallHome, "db", "home.sqlite3");
  const repo = join(dir, "work", "game");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@test.invalid");
  writeFileSync(join(repo, "README.md"), "game\n");
  mkdirSync(join(repo, "packages", "engine"), { recursive: true });
  writeFileSync(join(repo, "packages", "engine", "x.txt"), "x\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  let n = 0;
  const worktree = (path: string) => {
    git(repo, "worktree", "add", "-q", "-b", `wt-${n++}`, path);
    return realpathSync.native(path);
  };
  const cli = (argv: string[], cwd: string) => {
    let stdout = "";
    const code = runCli(argv, { cwd, env, stdout: t => { stdout += t; }, stderr: () => {} });
    return { code, json: stdout ? JSON.parse(stdout) : undefined };
  };
  return {
    dir, env, registry, home, recallHome, repo, worktree, cli,
    roots: () => listProjects(registry).map(p => p.rootPath).sort(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("gitWorktreeInfo tells a linked worktree from the main working tree", () => {
  const f = fixture();
  try {
    const inside = f.worktree(join(f.repo, ".claude", "worktrees", "feature-a"));
    const main = gitWorktreeInfo(join(f.repo, "packages"));
    assert.deepEqual(main, { top: f.repo, mainRoot: f.repo, linked: false });
    const linked = gitWorktreeInfo(join(inside, "packages", "engine"));
    assert.deepEqual(linked, { top: inside, mainRoot: f.repo, linked: true });
    assert.equal(gitWorktreeInfo(f.dir), null);
  } finally {
    f.cleanup();
  }
});

test("a linked worktree inside a registered repo routes to the repo's project and registers nothing", () => {
  const f = fixture();
  try {
    const project = registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const wt = f.worktree(join(f.repo, ".claude", "worktrees", "harbor-map"));
    assert.equal(whereProject(wt, f.env, f.registry, f.home).dbPath, project.dbPath);
    const ensured = ensureProjectForCwd(wt, f.env, f.registry, f.home, NOW);
    assert.equal(ensured.autoRegistered, false);
    assert.equal(ensured.project?.slug, "game");
    assert.deepEqual(f.roots(), [f.repo]);
  } finally {
    f.cleanup();
  }
});

test("a linked worktree outside the repo folder still routes to the repo's project", () => {
  const f = fixture();
  try {
    const project = registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const wt = f.worktree(join(f.dir, "elsewhere", "game-hotfix"));
    const where = f.cli(["where"], join(wt, "packages", "engine"));
    assert.equal(where.json.dbPath, project.dbPath);
    const ensured = ensureProjectForCwd(wt, f.env, f.registry, f.home, NOW);
    assert.equal(ensured.autoRegistered, false);
    assert.equal(ensured.dbPath, project.dbPath);
    assert.deepEqual(f.roots(), [f.repo]);
  } finally {
    f.cleanup();
  }
});

test("an unregistered repo first opened from a linked worktree registers the main working tree", () => {
  const f = fixture();
  try {
    const wt = f.worktree(join(f.dir, "elsewhere", "first-session"));
    const ensured = ensureProjectForCwd(wt, f.env, f.registry, f.home, NOW);
    assert.equal(ensured.autoRegistered, true);
    assert.equal(ensured.project?.rootPath, f.repo);
    assert.equal(ensured.project?.slug, "game");
    const again = ensureProjectForCwd(f.repo, f.env, f.registry, f.home, NOW);
    assert.equal(again.autoRegistered, false);
    assert.equal(again.dbPath, ensured.dbPath);
    assert.deepEqual(f.roots(), [f.repo]);
  } finally {
    f.cleanup();
  }
});

test("a worktree subfolder maps to the matching subfolder project of the main tree", () => {
  const f = fixture();
  try {
    registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const engine = registerProject({ slug: "engine", root: join(f.repo, "packages", "engine") }, NOW, f.registry);
    const wt = f.worktree(join(f.dir, "elsewhere", "engine-work"));
    assert.equal(whereProject(join(wt, "packages", "engine"), f.env, f.registry, f.home).dbPath, engine.dbPath);
    assert.equal(whereProject(join(wt, "packages"), f.env, f.registry, f.home).project?.slug, "game");
  } finally {
    f.cleanup();
  }
});

test("recall git auto in a linked worktree registers nothing and uses the repo's project", () => {
  const f = fixture();
  try {
    registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const wt = f.worktree(join(f.repo, ".claude", "worktrees", "harbor-rules"));
    const auto = f.cli(["git", "auto"], wt);
    assert.equal(auto.code, 0);
    assert.equal(auto.json.slug, "game");
    assert.equal(auto.json.root, f.repo);
    assert.deepEqual(f.roots(), [f.repo]);
  } finally {
    f.cleanup();
  }
});

test("recall git auto in a worktree of an unregistered repo registers the main working tree", () => {
  const f = fixture();
  try {
    const wt = f.worktree(join(f.dir, "elsewhere", "auto-first"));
    const auto = f.cli(["git", "auto"], wt);
    assert.equal(auto.code, 0);
    assert.equal(auto.json.root, f.repo);
    assert.deepEqual(f.roots(), [f.repo]);
  } finally {
    f.cleanup();
  }
});

test("recall git init and recall init in a linked worktree never register the worktree", () => {
  const f = fixture();
  try {
    const wt = f.worktree(join(f.repo, ".claude", "worktrees", "init-here"));
    assert.equal(f.cli(["git", "init"], wt).json.root, f.repo);
    assert.equal(f.cli(["init"], wt).json.project.rootPath, f.repo);
    assert.deepEqual(f.roots(), [f.repo]);
  } finally {
    f.cleanup();
  }
});

test("a repo inside a registered folder uses that folder's project in git commands", () => {
  const f = fixture();
  try {
    const workspace = registerProject({ slug: "work", root: join(f.dir, "work") }, NOW, f.registry);
    const auto = f.cli(["git", "auto"], join(f.repo, "packages"));
    assert.equal(auto.code, 0);
    assert.equal(auto.json.slug, "work");
    assert.equal(auto.json.dbPath, workspace.dbPath);
    assert.deepEqual(f.roots(), [join(f.dir, "work")]);
  } finally {
    f.cleanup();
  }
});

test("recall_graphs recommends the repo's graph for a worktree cwd outside the repo", () => {
  const f = fixture();
  try {
    const project = registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    const wt = f.worktree(join(f.dir, "elsewhere", "mcp-session"));
    mkdirSync(join(f.recallHome, "db"), { recursive: true });
    const store = new SqliteStore(project.dbPath);
    const router = new McpGraphRouter(store, { dbPath: project.dbPath, project: "game" }, f.env);
    try {
      const found = router.context().listGraphs!({ cwd: wt, limit: 5 }) as { recommended?: { graph: string } };
      assert.equal(found.recommended?.graph, "game");
    } finally {
      router.close();
      store.close();
    }
  } finally {
    f.cleanup();
  }
});

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0) / 2 ** 32);
}

test("property: any folder in any worktree routes to the repo project and the registry never grows", () => {
  const f = fixture();
  try {
    const project = registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    for (const seed of [3, 11, 99, 2026]) {
      const rand = rng(seed);
      // Alternate inside and outside the main folder so both layouts are always drawn.
      const place = seed % 2 === 1 ? join(f.repo, ".claude", "worktrees") : join(f.dir, "outside", `s${seed}`);
      const wt = f.worktree(join(place, `wt-${seed}`));
      for (let i = 0; i < 6; i++) {
        const parts = Array.from({ length: Math.floor(rand() * 4) }, () => ["src", "a b", "deep", "Ünï"][Math.floor(rand() * 4)]!);
        const folder = join(wt, ...parts);
        mkdirSync(folder, { recursive: true });
        const ensured = ensureProjectForCwd(folder, f.env, f.registry, f.home, NOW);
        assert.equal(ensured.dbPath, project.dbPath, `seed ${seed}: ${folder}`);
        assert.equal(ensured.autoRegistered, false, `seed ${seed}: ${folder}`);
      }
    }
    assert.deepEqual(f.roots(), [f.repo]);
  } finally {
    f.cleanup();
  }
});

test("recall git auto in a worktree subfolder uses the matching subfolder project of the main tree", () => {
  const f = fixture();
  try {
    registerProject({ slug: "game", root: f.repo }, NOW, f.registry);
    registerProject({ slug: "engine", root: join(f.repo, "packages", "engine") }, NOW, f.registry);
    const wt = f.worktree(join(f.dir, "elsewhere", "engine-session"));
    const auto = f.cli(["git", "auto"], join(wt, "packages", "engine"));
    assert.equal(auto.code, 0);
    assert.equal(auto.json.slug, "engine");
    assert.equal(listProjects(f.registry).length, 2);
  } finally {
    f.cleanup();
  }
});

test("team sync never publishes a graph rooted above the repository", () => {
  const f = fixture();
  try {
    registerProject({ slug: "work", root: join(f.dir, "work") }, NOW, f.registry);
    const remote = join(f.dir, "remote.git");
    git(f.dir, "init", "-q", "--bare", "-b", "main", remote);
    git(f.repo, "remote", "add", "origin", remote);
    const push = f.cli(["git", "push"], f.repo);
    assert.notEqual(push.code, 0);
    const init = f.cli(["git", "init"], f.repo);
    assert.notEqual(init.code, 0);
    const auto = f.cli(["git", "auto"], f.repo);
    assert.equal(auto.code, 0);
    assert.equal(auto.json.joined, false);
    assert.match(auto.json.reason, /above the repository/);
    const refs = spawnSync("git", ["ls-remote", remote, "refs/recall/*"], { encoding: "utf8" });
    assert.equal(refs.stdout.trim(), "");
  } finally {
    f.cleanup();
  }
});
