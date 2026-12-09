// Team memory from every session of a repository. A project's memory lives in
// the repository itself, on the hidden ref refs/recall/memory (one JSON file
// per cell); the graph under the Recall home is a local index of it. These
// tests pin three things end to end against a local bare remote:
//   - git linked worktrees (parallel agent sessions) push and pull the main
//     project's one graph, and the shared pre-push hook fires from them;
//   - `recall git init` chains to a pre-push hook it did not write (git-lfs
//     installs one) instead of leaving memory unsynced;
//   - the repository is the source of truth: a fresh clone or a deleted local
//     index rebuilds every shareable cell, and every write from any session
//     reaches the remote on the next push.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.js";
import { MEMORY_REF, exportFiles, toShared } from "./git-sync.js";
import { buildCell } from "./build.js";
import { handleMcpRequest } from "./mcp-server.js";
import { ensureProjectForCwd, listProjects } from "./routing.js";
import { SqliteStore } from "./store.js";
import type { Cell } from "./types.js";

const posixOnly = { skip: process.platform === "win32" };

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function team() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "recall-git-team-")));
  const remote = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  const seed = join(dir, "seed");
  git(dir, "init", "-q", "-b", "main", seed);
  git(seed, "config", "user.name", "Seed");
  git(seed, "config", "user.email", "seed@test.invalid");
  writeFileSync(join(seed, "README.md"), "project\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "origin", "main");

  // `recall` on PATH for the pre-push hook, running this source tree.
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const cliEntry = join(import.meta.dirname, "cli.ts");
  writeFileSync(join(binDir, "recall"), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning --import "${import.meta.resolve("tsx")}" "${cliEntry}" "$@"\n`, { mode: 0o755 });

  const member = (name: string) => {
    const path = join(dir, name);
    git(dir, "clone", "-q", remote, path);
    git(path, "config", "user.name", name);
    git(path, "config", "user.email", `${name}@test.invalid`);
    const env: NodeJS.ProcessEnv = { ...process.env, RECALL_HOME: join(dir, `${name}-recall-home`), HOME: join(dir, `${name}-home`) };
    delete env.RECALL_DB;
    delete env.RECALL_EMBEDDING_URL;
    mkdirSync(env.HOME!, { recursive: true });
    const registry = join(env.RECALL_HOME!, "db", "registry.sqlite3");
    const at = (cwd: string, argv: string[]) => {
      let stdout = "", stderr = "";
      const code = runCli(argv, { cwd, env, stdout: t => { stdout += t; }, stderr: t => { stderr += t; } });
      return { code, stdout, stderr, json: (() => { try { return JSON.parse(stdout); } catch { return undefined; } })() };
    };
    const run = (argv: string[]) => at(path, argv);
    const admitAt = (cwd: string, proposal: Record<string, unknown>) => {
      const file = join(dir, `${name}-proposal-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(file, JSON.stringify({ kind: "obs", body: "team fact", confidence: 0.6, ...proposal }));
      const r = at(cwd, ["admit", "--json", file, "--no-guidance", "--no-suggest-programs"]);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      return r.json.cell as Cell;
    };
    const admit = (proposal: Record<string, unknown>) => admitAt(path, proposal);
    const dbPath = () => run(["where"]).json.dbPath as string;
    const withStore = <T>(fn: (store: SqliteStore) => T): T => {
      const store = new SqliteStore(dbPath());
      try {
        return fn(store);
      } finally {
        store.close();
      }
    };
    const titles = () => withStore(s => s.all().filter(c => c.status === "active").map(c => c.title).sort());
    const shareable = () => withStore(s => exportFiles(s).files);
    let n = 0;
    const worktree = (where: string) => {
      const wt = join(dir, where);
      git(path, "worktree", "add", "-q", "-b", `${name}-wt-${n++}`, wt);
      git(wt, "config", "user.name", name);
      return realpathSync.native(wt);
    };
    const gitPushWithHook = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["push", "-q", ...args], { cwd, encoding: "utf8", env: { ...env, PATH: `${binDir}:${process.env.PATH}` } });
    const hooksDir = join(path, ".git", "hooks");
    return { name, path, env, registry, at, run, admit, admitAt, dbPath, withStore, titles, shareable, worktree, gitPushWithHook, hooksDir };
  };
  return { dir, remote, member, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function remoteFiles(remote: string): Map<string, string> {
  const r = spawnSync("git", ["ls-tree", "-r", "--name-only", MEMORY_REF], { cwd: remote, encoding: "utf8" });
  const names = r.status === 0 ? r.stdout.trim().split("\n").filter(Boolean) : [];
  return new Map(names.map(f => [f, git(remote, "show", `${MEMORY_REF}:${f}`) + "\n"]));
}

const remoteText = (remote: string) => [...remoteFiles(remote).values()].join("\n");

function commitIn(cwd: string, file: string) {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", `add ${file}`);
}

// ---------- worktrees: one graph, one ref, one hook ----------

test("recall git push and pull from a linked worktree use the main project's graph and the shared ref", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const ben = t.member("ben");
    assert.equal(ana.run(["git", "init"]).code, 0);
    const wt = ana.worktree("ana-feature");

    const fromWt = ana.at(wt, ["where"]).json;
    assert.equal(fromWt.dbPath, ana.dbPath(), "worktree routed to a graph other than the project's");

    ana.admitAt(wt, { title: "Written in the worktree" });
    const push = ana.at(wt, ["git", "push"]);
    assert.equal(push.code, 0, push.stdout + push.stderr);
    assert.equal(push.json.pushed, true);
    assert.match(remoteText(t.remote), /Written in the worktree/);

    ben.run(["git", "init"]);
    ben.admit({ title: "Ben's fact" });
    assert.equal(ben.run(["git", "push"]).json.pushed, true);
    const pull = ana.at(wt, ["git", "pull"]);
    assert.equal(pull.code, 0, pull.stdout + pull.stderr);
    assert.deepEqual(ana.titles(), ["Ben's fact", "Written in the worktree"]);

    assert.deepEqual(listProjects(ana.registry).map(p => p.rootPath), [ana.path], "the worktree was registered as a project");
  } finally {
    t.cleanup();
  }
});

test("recall git init from a linked worktree installs the hook where git runs it, and a plain git push from the worktree exports the project graph", posixOnly, () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const wt = ana.worktree("ana-feature");
    const init = ana.at(wt, ["git", "init"]);
    assert.equal(init.code, 0, init.stdout + init.stderr);
    assert.equal(realpathSync.native(init.json.hookPath), join(ana.hooksDir, "pre-push"));
    assert.match(readFileSync(join(ana.hooksDir, "pre-push"), "utf8"), /recall git push/);

    ana.admit({ title: "Written in the main folder" });
    ana.admitAt(wt, { title: "Written in the worktree" });
    commitIn(wt, "feature.txt");
    const r = ana.gitPushWithHook(wt, "origin", "HEAD");
    assert.equal(r.status, 0, r.stderr);
    const text = remoteText(t.remote);
    assert.match(text, /Written in the main folder/);
    assert.match(text, /Written in the worktree/);
  } finally {
    t.cleanup();
  }
});

// ---------- chaining to a pre-push hook Recall did not write ----------

function foreignHook(hooksDir: string, log: string, exitCode = 0): string {
  // Records its arguments and its stdin (the refs being pushed), as git-lfs's
  // pre-push hook reads them.
  const script = `#!/bin/sh\necho "args: $*" >> "${log}"\nwhile read line; do echo "stdin: $line" >> "${log}"; done\nexit ${exitCode}\n`;
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, "pre-push"), script, { mode: 0o755 });
  return script;
}

test("recall git init chains to an existing pre-push hook: it still runs with the same arguments and input, and memory is pushed", posixOnly, () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const log = join(t.dir, "foreign.log");
    const original = foreignHook(ana.hooksDir, log);

    const init = ana.run(["git", "init"]);
    assert.equal(init.code, 0, init.stdout + init.stderr);
    assert.equal(init.json.hook, "chained");
    assert.equal(readFileSync(join(ana.hooksDir, "pre-push.recall-chained"), "utf8"), original);
    assert.match(readFileSync(join(ana.hooksDir, "pre-push"), "utf8"), /recall git push/);

    ana.admit({ title: "Pushed past a chained hook" });
    commitIn(ana.path, "change.txt");
    const r = ana.gitPushWithHook(ana.path, "origin", "main");
    assert.equal(r.status, 0, r.stderr);
    const seen = readFileSync(log, "utf8");
    assert.match(seen, new RegExp(`^args: origin ${t.remote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.match(seen, /^stdin: refs\/heads\/main [0-9a-f]{40} refs\/heads\/main [0-9a-f]{40}$/m);
    assert.match(remoteText(t.remote), /Pushed past a chained hook/);

    // Idempotent: a second init leaves both hooks as they are.
    const again = ana.run(["git", "init"]);
    assert.equal(again.json.hook, "current");
    assert.equal(readFileSync(join(ana.hooksDir, "pre-push.recall-chained"), "utf8"), original);
  } finally {
    t.cleanup();
  }
});

test("a chained hook that fails still blocks the push, and no memory is published", posixOnly, () => {
  const t = team();
  try {
    const ana = t.member("ana");
    foreignHook(ana.hooksDir, join(t.dir, "foreign.log"), 2);
    assert.equal(ana.run(["git", "init"]).json.hook, "chained");
    ana.admit({ title: "Must not leave while the hook says no" });
    commitIn(ana.path, "change.txt");
    const before = git(t.remote, "rev-parse", "main");
    const r = ana.gitPushWithHook(ana.path, "origin", "main");
    assert.notEqual(r.status, 0, "the push went through although the chained hook failed");
    assert.equal(git(t.remote, "rev-parse", "main"), before);
    assert.equal(remoteFiles(t.remote).size, 0);
  } finally {
    t.cleanup();
  }
});

test("a tool that rewrites its own hook over Recall's is chained again without a duplicate; a different hook is never overwritten", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const log = join(t.dir, "foreign.log");
    const original = foreignHook(ana.hooksDir, log);
    assert.equal(ana.run(["git", "init"]).json.hook, "chained");

    // The same tool reinstalls the same hook over Recall's (git lfs update --force).
    foreignHook(ana.hooksDir, log);
    assert.equal(ana.run(["git", "init"]).json.hook, "chained");
    assert.equal(readFileSync(join(ana.hooksDir, "pre-push.recall-chained"), "utf8"), original);
    assert.match(readFileSync(join(ana.hooksDir, "pre-push"), "utf8"), /recall git push/);

    // A different hook while the chained slot is taken: leave both alone.
    const other = "#!/bin/sh\necho other\nexit 0\n";
    writeFileSync(join(ana.hooksDir, "pre-push"), other, { mode: 0o755 });
    const init = ana.run(["git", "init"]);
    assert.equal(init.json.hook, "foreign-hook");
    assert.equal(readFileSync(join(ana.hooksDir, "pre-push"), "utf8"), other);
    assert.equal(readFileSync(join(ana.hooksDir, "pre-push.recall-chained"), "utf8"), original);
  } finally {
    t.cleanup();
  }
});

// ---------- the repository is the source of truth ----------

function richHistory(ana: ReturnType<ReturnType<typeof team>["member"]>) {
  const a = ana.admit({ title: "Use WAL mode for the event store", tags: ["topic:storage"] });
  const b = ana.admit({ kind: "dec", title: "Cache layer stays for cold starts", edges: [{ relation: "depends_on", target: a.key }] });
  const old = ana.admit({ title: "Retry forever on 503" });
  ana.admit({ title: "Retry three times on 503", edges: [{ relation: "supersedes", target: old.key }] });
  ana.admit({ kind: "tsk", title: "Add a timeout to the retry path", edges: [{ relation: "derived_from", target: b.key }] });
  ana.admit({ title: "Scratch note", props: { localOnly: true } });
  ana.admit({ title: "Staging creds", sensitivity: "secret" });
}

test("a fresh clone with refs/recall/memory rebuilds every shareable cell with no prior local graph", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    richHistory(ana);
    assert.equal(ana.run(["git", "push"]).json.pushed, true);

    const cy = t.member("cy");
    assert.ok(!existsSync(join(cy.env.RECALL_HOME!, "db")), "cy already had a local graph");
    const auto = cy.run(["git", "auto"]);
    assert.equal(auto.code, 0, auto.stdout + auto.stderr);
    assert.equal(auto.json.joined, true);

    // Byte-for-byte: what cy would publish is what ana published.
    assert.deepEqual(cy.shareable(), ana.shareable());
    assert.deepEqual(cy.shareable(), remoteFiles(t.remote));
    assert.deepEqual(cy.titles(), [
      "Add a timeout to the retry path",
      "Cache layer stays for cold starts",
      "Retry three times on 503",
      "Use WAL mode for the event store",
    ]);
  } finally {
    t.cleanup();
  }
});

test("deleting the local graph and pulling restores everything shareable", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    richHistory(ana);
    assert.equal(ana.run(["git", "push"]).json.pushed, true);
    const before = ana.shareable();
    const db = ana.dbPath();
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    assert.equal(ana.titles().length, 0, "the local graph survived deletion");

    const pull = ana.run(["git", "pull"]);
    assert.equal(pull.code, 0, pull.stdout + pull.stderr);
    assert.deepEqual(ana.shareable(), before);
    // Local-only and secret cells were never in the repository, so they are gone.
    assert.ok(!ana.titles().includes("Scratch note"));
    assert.ok(!ana.titles().includes("Staging creds"));
  } finally {
    t.cleanup();
  }
});

test("every write from any session, worktree or MCP server reaches the remote on the next push", posixOnly, () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    const wtA = ana.worktree("session-a");
    const wtB = ana.worktree("session-b");
    mkdirSync(join(wtB, "src", "deep"), { recursive: true });

    ana.admit({ title: "From the main folder" });
    ana.admitAt(wtA, { title: "From worktree A" });
    ana.admitAt(join(wtB, "src", "deep"), { title: "From a subfolder of worktree B" });
    // An MCP server started in a worktree resolves its graph the way recall-mcp does.
    const route = ensureProjectForCwd(wtA, ana.env, ana.registry);
    const store = new SqliteStore(route.dbPath);
    try {
      const res = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall_write", arguments: { kind: "obs", title: "From an MCP server in worktree A", body: "team fact", confidence: 0.6 } } }, store);
      assert.ok(res && !("error" in res && res.error), JSON.stringify(res));
    } finally {
      store.close();
    }

    commitIn(wtB, "b.txt");
    const r = ana.gitPushWithHook(wtB, "origin", "HEAD");
    assert.equal(r.status, 0, r.stderr);
    const remote = remoteFiles(t.remote);
    assert.deepEqual(remote, ana.shareable(), "the remote differs from the project's shareable graph");
    const text = [...remote.values()].join("\n");
    for (const title of ["From the main folder", "From worktree A", "From a subfolder of worktree B", "From an MCP server in worktree A"]) {
      assert.ok(text.includes(title), `missing on the remote: ${title}`);
    }
  } finally {
    t.cleanup();
  }
});

// ---------- graph snapshots ----------

/** Publish files to the remote's memory ref the way an older Recall did. */
function publishRaw(remote: string, files: Record<string, string>) {
  const tip = git(remote, "rev-parse", MEMORY_REF);
  const index = join(remote, "recall-test-index");
  const env = { ...process.env, GIT_INDEX_FILE: index, GIT_CONFIG_NOSYSTEM: "1" };
  const run = (args: string[], input?: string) => {
    const r = spawnSync("git", args, { cwd: remote, encoding: "utf8", env, input });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  run(["read-tree", tip]);
  for (const [path, content] of Object.entries(files)) {
    const blob = run(["hash-object", "-w", "--stdin"], content);
    run(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
  }
  const tree = run(["write-tree"]);
  const commit = run(["-c", "user.name=Old", "-c", "user.email=old@test.invalid", "commit-tree", tree, "-p", tip, "-m", "older recall"]);
  run(["update-ref", MEMORY_REF, commit]);
  rmSync(index, { force: true });
}

test("health and eval snapshots are not shared: ones already on the remote are not imported and leave the ref on the next push", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    ana.admit({ title: "Ordinary project fact" });
    // This clone's own snapshot, as the operator writes it.
    const own = buildCell({ kind: "obs", title: "Memory health: 0/1/2 (pressured/stale/conflicts)", body: "snapshot", confidence: 0.9 }, { key: "drv_memory_health_aaaaaaaaaaaaaaaaaaaaaaaa", now: "2026-12-09T00:00:00.000Z" });
    ana.withStore(s => s.put(own));
    assert.equal(ana.run(["git", "push"]).json.pushed, true);
    assert.ok(![...remoteFiles(t.remote).keys()].some(f => f.includes("drv_")), "a new push published a snapshot");

    // An older Recall published snapshots before this rule existed.
    const old = buildCell({ kind: "ver", title: "Eval recall-default: passed (score 1)", body: "snapshot", confidence: 0.9 }, { key: "drv_eval_run_bbbbbbbbbbbbbbbbbbbbbbbb", now: "2026-12-09T00:00:00.000Z" });
    publishRaw(t.remote, {
      [`cells/dr/${own.key}.json`]: JSON.stringify(toShared(own), null, 2) + "\n",
      [`cells/dr/${old.key}.json`]: JSON.stringify(toShared(old), null, 2) + "\n",
    });
    assert.equal([...remoteFiles(t.remote).keys()].filter(f => f.includes("drv_")).length, 2);

    const cy = t.member("cy");
    assert.equal(cy.run(["git", "auto"]).json.joined, true);
    assert.deepEqual(cy.titles(), ["Ordinary project fact"], "a published snapshot was imported");

    const push = ana.run(["git", "push"]);
    assert.equal(push.code, 0, push.stdout + push.stderr);
    assert.equal(push.json.pushed, true);
    const after = [...remoteFiles(t.remote).keys()];
    assert.ok(!after.some(f => f.includes("drv_")), `snapshots still on the ref: ${after.join(", ")}`);
    assert.match(remoteText(t.remote), /Ordinary project fact/);
    assert.ok(ana.withStore(s => s.get(own.key)), "the clone's own snapshot was removed locally");
    assert.equal(ana.withStore(s => s.get(old.key)), undefined, "another clone's snapshot was imported");
  } finally {
    t.cleanup();
  }
});
