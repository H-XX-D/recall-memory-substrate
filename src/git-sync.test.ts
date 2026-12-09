// Team memory through git: a repo's project graph is written to the hidden
// ref refs/recall/memory (one JSON file per cell), pushed with the repo, and
// merged by every clone. These tests pin the merge algebra, the privacy
// filter, and full two-clone round trips against a local bare remote.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCell } from "./build.js";
import { runCli } from "./cli.js";
import { MEMORY_REF, fromShared, mergeShared, shareDecision, toShared, type SharedCell } from "./git-sync.js";
import { SqliteStore } from "./store.js";
import type { Cell } from "./types.js";

// ---------- pure: projection, privacy, merge algebra ----------

const T0 = "2026-12-01T00:00:00.000Z";
const later = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

function make(key: string, extra: Partial<Parameters<typeof buildCell>[0]> = {}, now = T0): Cell {
  return buildCell({ kind: "obs", title: `cell ${key}`, body: "plain project fact", confidence: 0.7, ...extra }, { key, now });
}

test("the shared projection drops locally derived scores and project scope", () => {
  const cell = make("aaaaaaaa-0000-0000-0000-000000000001");
  const tweaked: Cell = {
    ...cell,
    scope: { ...cell.scope, project: "my-folder-name" },
    scores: { ...cell.scores, effective: 0.123, currency: 0.456, salience: 0.789, salienceSeed: 0.9 },
    lastSalientAt: later(5),
  };
  const shared = toShared(tweaked);
  assert.deepEqual(toShared(cell), shared, "derived fields must not change the shared form");
  assert.equal(shared.scores.conf, cell.scores.conf);
  assert.ok(!("effective" in shared.scores) && !("salience" in shared.scores) && !("currency" in shared.scores));
  assert.ok(!("lastSalientAt" in shared));
  assert.ok(!("project" in shared.scope));
});

test("hydrating a shared cell keeps local derived scores and the local project", () => {
  const local = make("aaaaaaaa-0000-0000-0000-000000000002");
  const withLocal: Cell = { ...local, scores: { ...local.scores, effective: 0.42, salience: 0.3 } };
  const remote = toShared({ ...local, title: "edited by a teammate", updatedAt: later(10) });
  const hydrated = fromShared(remote, withLocal, "here");
  assert.equal(hydrated.title, "edited by a teammate");
  assert.equal(hydrated.scores.effective, 0.42);
  assert.equal(hydrated.scores.salience, 0.3);
  assert.equal(hydrated.scope.project, "here");
  const fresh = fromShared(remote, undefined, "here");
  assert.equal(fresh.scores.effective, fresh.scores.conf * fresh.scores.actorCalibration);
});

test("secret cells, credential text, personal data and localOnly cells are not shared", () => {
  const cases: Array<[Cell, string]> = [
    [make("aaaaaaaa-0000-0000-0000-000000000010", { sensitivity: "secret" }), "secret"],
    [make("aaaaaaaa-0000-0000-0000-000000000011", { body: "deploy with token ghp_abcdefghijklmnopqrstuvwxyz0123456789" }), "credential"],
    [make("aaaaaaaa-0000-0000-0000-000000000012", { body: "ask jane.doe@example.com before merging" }), "personal data"],
    [make("aaaaaaaa-0000-0000-0000-000000000013", { props: { localOnly: true } }), "localOnly"],
  ];
  for (const [cell, label] of cases) {
    const decision = shareDecision(cell);
    assert.equal(decision.share, false, label);
    assert.ok(decision.reason && decision.reason.length > 0, label);
  }
  assert.equal(shareDecision(make("aaaaaaaa-0000-0000-0000-000000000014")).share, true, "default-private project memory is shared");
});

test("per-graph health and eval snapshots are withheld; other derived and ordinary cells are still shared", () => {
  for (const key of ["drv_memory_health_e03fd4008b06d00f7a2ad963", "drv_eval_run_3a8d1a2c0cd73dd84512851c"]) {
    const decision = shareDecision(make(key, { kind: "obs", title: "Memory health: 0/22/155" }));
    assert.equal(decision.share, false, key);
    assert.match(decision.reason ?? "", /snapshot/, key);
  }
  assert.equal(shareDecision(make("drv_witness_program_tripped_1")).share, true, "only graph snapshots are withheld");
  assert.equal(shareDecision(make("aaaaaaaa-0000-0000-0000-000000000015")).share, true);
});

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0) / 2 ** 32);
}

const KEY = "bbbbbbbb-0000-0000-0000-000000000001";
const TARGETS = ["cccccccc-0000-0000-0000-000000000001", "cccccccc-0000-0000-0000-000000000002", "cccccccc-0000-0000-0000-000000000003"];

function variant(rand: () => number): SharedCell {
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
  const base = make(KEY, { title: pick(["alpha", "beta", "gamma"]), body: pick(["one", "two"]) }, later(Math.floor(rand() * 3)));
  const edges: Cell["edgesOut"] = TARGETS.filter(() => rand() < 0.5).map(target => ({ source: KEY, relation: pick(["supports", "depends_on"] as const), target, weight: pick([0.5, 0.8]) }));
  const status = pick<Cell["status"]>(["active", "active", "superseded", "annexed"]);
  const lineage = TARGETS.filter(() => rand() < 0.3);
  return toShared({ ...base, edgesOut: edges, status, lineage });
}

const canon = (c: SharedCell) => JSON.stringify(c);

test("property: merge is commutative, associative and idempotent", () => {
  for (const seed of [3, 11, 97, 4242, 90001]) {
    const rand = rng(seed);
    for (let i = 0; i < 200; i++) {
      const a = variant(rand), b = variant(rand), c = variant(rand);
      assert.equal(canon(mergeShared(a, b)), canon(mergeShared(b, a)), `commutative, seed ${seed} #${i}`);
      assert.equal(canon(mergeShared(mergeShared(a, b), c)), canon(mergeShared(a, mergeShared(b, c))), `associative, seed ${seed} #${i}`);
      assert.equal(canon(mergeShared(a, a)), canon(a), `idempotent, seed ${seed} #${i}`);
    }
  }
});

// Lineage is written once, when the superseding cell is created, so it is
// authored content: it travels with the newer edit rather than as a union.
test("property: merge never loses an edge, lineage follows the newer edit, and supersession is never undone", () => {
  for (const seed of [5, 23, 777]) {
    const rand = rng(seed);
    for (let i = 0; i < 200; i++) {
      const a = variant(rand), b = variant(rand);
      const m = mergeShared(a, b);
      const edgeKeys = (c: SharedCell) => new Set(c.edgesOut.map(e => `${e.relation}>${e.target}`));
      for (const k of [...edgeKeys(a), ...edgeKeys(b)]) assert.ok(edgeKeys(m).has(k), `edge ${k} lost, seed ${seed}`);
      const newer = a.updatedAt > b.updatedAt ? a : b.updatedAt > a.updatedAt ? b : undefined;
      if (newer) assert.deepEqual(m.lineage, newer.lineage, `lineage not from newer edit, seed ${seed}`);
      if (a.status !== "active" || b.status !== "active") assert.notEqual(m.status, "active", `status regressed, seed ${seed}`);
    }
  }
});

test("the newer authored edit wins regardless of argument order", () => {
  const old = toShared(make(KEY, { title: "old title" }, later(0)));
  const neu = toShared(make(KEY, { title: "new title" }, later(30)));
  assert.equal(mergeShared(old, neu).title, "new title");
  assert.equal(mergeShared(neu, old).title, "new title");
});

// ---------- git: two clones and a bare remote ----------

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function team() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "recall-git-sync-")));
  const remote = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  const seed = join(dir, "seed");
  git(dir, "init", "-q", seed);
  git(seed, "config", "user.name", "Seed");
  git(seed, "config", "user.email", "seed@test.invalid");
  writeFileSync(join(seed, "README.md"), "project\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "branch", "-M", "main");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "origin", "main");
  const member = (name: string) => {
    const path = join(dir, name);
    git(dir, "clone", "-q", remote, path);
    git(path, "config", "user.name", name);
    git(path, "config", "user.email", `${name}@test.invalid`);
    const env: NodeJS.ProcessEnv = { ...process.env, RECALL_HOME: join(dir, `${name}-recall-home`), HOME: join(dir, `${name}-home`) };
    delete env.RECALL_DB;
    delete env.RECALL_EMBEDDING_URL;
    mkdirSync(env.HOME!, { recursive: true });
    const run = (argv: string[]) => {
      let stdout = "", stderr = "";
      const code = runCli(argv, { cwd: path, env, stdout: t => { stdout += t; }, stderr: t => { stderr += t; } });
      return { code, stdout, stderr, json: (() => { try { return JSON.parse(stdout); } catch { return undefined; } })() };
    };
    const admit = (proposal: Record<string, unknown>) => {
      const file = join(dir, `${name}-proposal-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(file, JSON.stringify({ kind: "obs", body: "team fact", confidence: 0.6, ...proposal }));
      const r = run(["admit", "--json", file, "--no-guidance", "--no-suggest-programs"]);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      return r.json.cell as Cell;
    };
    const titles = () => {
      const where = run(["where"]).json;
      const store = new SqliteStore(where.dbPath);
      try {
        return store.all().filter(c => c.status === "active").map(c => c.title).sort();
      } finally {
        store.close();
      }
    };
    return { path, env, run, admit, titles };
  };
  return { dir, remote, member, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function remoteFiles(remote: string): string[] {
  const r = spawnSync("git", ["ls-tree", "-r", "--name-only", MEMORY_REF], { cwd: remote, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim().split("\n").filter(Boolean) : [];
}

function remoteText(remote: string): string {
  return remoteFiles(remote).map(f => git(remote, "show", `${MEMORY_REF}:${f}`)).join("\n");
}

test("git init registers the repo root and installs the pre-push hook", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    mkdirSync(join(ana.path, "src", "deep"), { recursive: true });
    const sub = runCli(["git", "init"], { cwd: join(ana.path, "src", "deep"), env: ana.env, stdout: () => {}, stderr: () => {} });
    assert.equal(sub, 0);
    const where = ana.run(["where"]).json;
    assert.equal(where.scope, "project");
    assert.equal(realpathSync.native(where.project?.rootPath ?? where.root ?? ana.path), ana.path);
    const hook = readFileSync(join(ana.path, ".git", "hooks", "pre-push"), "utf8");
    assert.match(hook, /recall git push/);
  } finally {
    t.cleanup();
  }
});

test("memory written in one clone arrives in another; secrets never reach the remote", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const ben = t.member("ben");
    assert.equal(ana.run(["git", "init"]).code, 0);
    ana.admit({ title: "Use WAL mode for the event store" });
    ana.admit({ title: "Prod deploy key", body: "key is ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    ana.admit({ title: "Scratch note", props: { localOnly: true } });
    const push = ana.run(["git", "push"]);
    assert.equal(push.code, 0, push.stdout + push.stderr);
    assert.equal(push.json.pushed, true);

    const text = remoteText(t.remote);
    assert.match(text, /Use WAL mode for the event store/);
    assert.doesNotMatch(text, /ghp_|Prod deploy key/);
    assert.doesNotMatch(text, /Scratch note/);

    assert.equal(ben.run(["git", "init"]).code, 0);
    const pull = ben.run(["git", "pull"]);
    assert.equal(pull.code, 0, pull.stdout + pull.stderr);
    assert.deepEqual(ben.titles(), ["Use WAL mode for the event store"]);
  } finally {
    t.cleanup();
  }
});

test("concurrent writers converge: both clones end with both memories", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const ben = t.member("ben");
    ana.run(["git", "init"]);
    ben.run(["git", "init"]);
    ana.admit({ title: "Ana: cache layer is safe to remove" });
    ben.admit({ title: "Ben: retry path needs a timeout" });
    assert.equal(ana.run(["git", "push"]).json.pushed, true);
    const benPush = ben.run(["git", "push"]);
    assert.equal(benPush.code, 0, benPush.stdout + benPush.stderr);
    assert.equal(benPush.json.pushed, true);
    ana.run(["git", "pull"]);
    const both = ["Ana: cache layer is safe to remove", "Ben: retry path needs a timeout"];
    assert.deepEqual(ana.titles(), both);
    assert.deepEqual(ben.titles(), both);
  } finally {
    t.cleanup();
  }
});

test("a teammate's supersession travels and retires the old memory", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const ben = t.member("ben");
    ana.run(["git", "init"]);
    ben.run(["git", "init"]);
    const old = ana.admit({ title: "Cache layer is safe to remove" });
    ana.run(["git", "push"]);
    ben.run(["git", "pull"]);
    ben.admit({ title: "Cache layer is still needed for cold starts", edges: [{ relation: "supersedes", target: old.key }] });
    assert.equal(ben.run(["git", "push"]).json.pushed, true);
    ana.run(["git", "pull"]);
    assert.deepEqual(ana.titles(), ["Cache layer is still needed for cold starts"]);
  } finally {
    t.cleanup();
  }
});

test("pushing twice with no new memory makes no new commit", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    ana.admit({ title: "Stable fact" });
    ana.run(["git", "push"]);
    const tip = git(t.remote, "rev-parse", MEMORY_REF);
    const again = ana.run(["git", "push"]);
    assert.equal(again.json.committed, false);
    assert.equal(git(t.remote, "rev-parse", MEMORY_REF), tip);
  } finally {
    t.cleanup();
  }
});

// The shim is a POSIX shell script; Windows git runs hooks through its own sh,
// but the test shim path handling differs, so this end-to-end check is POSIX-only.
test("a plain git push sends the memory ref through the pre-push hook", { skip: process.platform === "win32" }, () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    ana.admit({ title: "Pushed by the hook" });
    writeFileSync(join(ana.path, "change.txt"), "x\n");
    git(ana.path, "add", ".");
    git(ana.path, "commit", "-qm", "change");
    const binDir = join(t.dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const cliEntry = join(import.meta.dirname, "cli.ts");
    const shim = join(binDir, "recall");
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning --import "${import.meta.resolve("tsx")}" "${cliEntry}" "$@"\n`, { mode: 0o755 });
    const r = spawnSync("git", ["push", "-q", "origin", "main"], {
      cwd: ana.path, encoding: "utf8",
      env: { ...ana.env, PATH: `${binDir}:${process.env.PATH}` },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(remoteText(t.remote), /Pushed by the hook/);
  } finally {
    t.cleanup();
  }
});

test("pull with no memory on the remote yet is a clean no-op", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    const pull = ana.run(["git", "pull"]);
    assert.equal(pull.code, 0, pull.stdout + pull.stderr);
    assert.equal(pull.json.remoteHasMemory, false);
    assert.ok(!existsSync(join(t.remote, "refs", "recall")));
  } finally {
    t.cleanup();
  }
});

test("session auto-sync leaves a repo nobody opted in untouched", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.admit({ title: "Private until someone opts in" });
    const auto = ana.run(["git", "auto"]);
    assert.equal(auto.code, 0, auto.stdout + auto.stderr);
    assert.equal(auto.json.joined, false);
    assert.ok(!existsSync(join(ana.path, ".git", "hooks", "pre-push")), "hook installed without opt-in");
    assert.deepEqual(remoteFiles(t.remote), [], "memory published without opt-in");
  } finally {
    t.cleanup();
  }
});

test("session auto-sync joins a fresh clone to team memory already on the remote", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    ana.admit({ title: "Team convention: squash merges only" });
    ana.run(["git", "push"]);
    const cy = t.member("cy");
    const auto = cy.run(["git", "auto"]);
    assert.equal(auto.code, 0, auto.stdout + auto.stderr);
    assert.equal(auto.json.joined, true);
    assert.ok(readFileSync(join(cy.path, ".git", "hooks", "pre-push"), "utf8").includes("recall git push"));
    assert.deepEqual(cy.titles(), ["Team convention: squash merges only"]);
  } finally {
    t.cleanup();
  }
});

test("session auto-sync outside a repository still gives the folder its own graph", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const loose = join(t.dir, "loose-folder");
    mkdirSync(loose);
    let stdout = "";
    const code = runCli(["git", "auto"], { cwd: loose, env: ana.env, stdout: s => { stdout += s; }, stderr: () => {} });
    assert.equal(code, 0);
    const out = JSON.parse(stdout);
    assert.equal(out.repo, false);
    assert.equal(out.scope, "project");
    assert.equal(out.autoRegistered, true);
  } finally {
    t.cleanup();
  }
});

test("links from shared memory to withheld memory are not published", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    ana.run(["git", "init"]);
    const secret = ana.admit({ title: "Staging creds", sensitivity: "secret" });
    ana.admit({ title: "Deploy uses staging creds", edges: [{ relation: "depends_on", target: secret.key }] });
    assert.equal(ana.run(["git", "push"]).json.pushed, true);
    const text = remoteText(t.remote);
    assert.match(text, /Deploy uses staging creds/);
    assert.ok(!text.includes(secret.key), "a withheld cell's key leaked through an edge");
  } finally {
    t.cleanup();
  }
});

test("a teammate's edit never overwrites a cell this clone marked local-only", () => {
  const t = team();
  try {
    const ana = t.member("ana");
    const ben = t.member("ben");
    ana.run(["git", "init"]);
    ben.run(["git", "init"]);
    const cell = ana.admit({ title: "Original wording" });
    ana.run(["git", "push"]);
    ben.run(["git", "pull"]);
    const benDb = ben.run(["where"]).json.dbPath;
    const benStore = new SqliteStore(benDb);
    const mine = benStore.get(cell.key)!;
    benStore.put({ ...mine, title: "Ben's private rewording", props: { ...mine.props, localOnly: true } });
    benStore.close();
    const anaStore = new SqliteStore(ana.run(["where"]).json.dbPath);
    const theirs = anaStore.get(cell.key)!;
    anaStore.put({ ...theirs, title: "Ana's newer wording", updatedAt: new Date(Date.parse(theirs.updatedAt) + 60_000).toISOString() });
    anaStore.close();
    assert.equal(ana.run(["git", "push"]).json.pushed, true);
    ben.run(["git", "pull"]);
    const check = new SqliteStore(benDb);
    try {
      assert.equal(check.get(cell.key)!.title, "Ben's private rewording");
    } finally {
      check.close();
    }
  } finally {
    t.cleanup();
  }
});
