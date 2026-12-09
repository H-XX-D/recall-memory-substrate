// Project first, home only as a fallback. A compile routed to a project graph
// answers from that graph alone whenever it has relevant cells. Only when it
// has none does it look in the home graph, first at home cells tagged with
// the project, and only then, as a last resort, at the whole home graph.
// Every borrowed line is labelled with the graph it came from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCell } from "./build.js";
import { runCli } from "./cli.js";
import { formatContextPacket } from "./compile.js";
import { compileProjectFirst, projectTagMatches } from "./home-fallback.js";
import { handleMcpRequest } from "./mcp-server.js";
import { McpGraphRouter } from "./mcp-routing.js";
import { homeDbPath, registerProject } from "./routing.js";
import { SqliteStore } from "./store.js";
import type { Cell } from "./types.js";

const NOW = "2026-12-09T12:00:00.000Z";
const cell = (title: string, project: string, extra: Record<string, unknown> = {}): Cell =>
  buildCell({ kind: "obs", title, body: `${title}. Recorded for the test.`, confidence: 0.7, project, ...extra } as never, { now: NOW });

function stores(project: Cell[], home: Cell[]) {
  const p = new SqliteStore(":memory:");
  const h = new SqliteStore(":memory:");
  for (const c of project) p.put(c);
  for (const c of home) h.put(c);
  return { project: p, home: h, close: () => { p.close(); h.close(); } };
}

const text = (packet: ReturnType<typeof compileProjectFirst>) => formatContextPacket(packet);

test("a project graph that answers gets no home cells", () => {
  const s = stores(
    [cell("Harbor water shader uses planar reflections", "default")],
    [cell("Harbor water shader legacy note from home", "mygame")],
  );
  try {
    const out = text(compileProjectFirst(s.project, "harbor water shader", { graph: "mygame" }, { home: s.home, project: "mygame" }));
    assert.match(out, /planar reflections/);
    assert.doesNotMatch(out, /legacy note from home/);
    assert.doesNotMatch(out, /\[graph:home\]/);
    assert.match(out, /home_fallback=not_needed/);
  } finally {
    s.close();
  }
});

test("an empty project answer falls back to home cells tagged with the project, labelled", () => {
  const s = stores(
    [cell("Lobby stances use nine clips", "default")],
    [
      cell("Kraken boss arena needs a second exit", "MyGame"),
      cell("Kraken boss arena in another game entirely", "othergame"),
    ],
  );
  try {
    const out = text(compileProjectFirst(s.project, "kraken boss arena", { graph: "mygame" }, { home: s.home, project: "mygame" }));
    assert.match(out, /\[graph:home\][^\n]*second exit/);
    assert.doesNotMatch(out, /another game entirely/);
    assert.match(out, /home_fallback=project_tagged/);
    assert.doesNotMatch(out, /Lobby stances/);
  } finally {
    s.close();
  }
});

test("the whole home graph is searched only when tagged home cells have nothing either", () => {
  const s = stores(
    [cell("Lobby stances use nine clips", "default")],
    [
      cell("MyGame build pipeline note", "mygame"),
      cell("Quaternion drift fix for spinning props", "thirdgame"),
    ],
  );
  try {
    const out = text(compileProjectFirst(s.project, "quaternion drift spinning props", { graph: "mygame" }, { home: s.home, project: "mygame" }));
    assert.match(out, /\[graph:home\][^\n]*Quaternion drift/);
    assert.match(out, /home_fallback=whole_home/);
  } finally {
    s.close();
  }
});

test("per-graph runtime snapshots do not count as the project answering", () => {
  const snapshot = { ...cell("Memory health: 0/0/0 (pressured/stale/conflicts)", "default"), key: "drv_memory_health_0123456789abcdef01234567" };
  const s = stores([snapshot], [cell("Memory health budget for the Harbor scene", "mygame")]);
  try {
    const out = text(compileProjectFirst(s.project, "memory health", { graph: "mygame" }, { home: s.home, project: "mygame" }));
    assert.match(out, /\[graph:home\][^\n]*Harbor scene/);
  } finally {
    s.close();
  }
});

test("the project filter applies before the search limit", () => {
  const noise = Array.from({ length: 80 }, (_, i) => cell(`Cobalt lighting pass ${i} for another game`, "othergame"));
  const s = stores([], [...noise, cell("Cobalt lighting pass for the Harbor temple", "mygame")]);
  try {
    const out = text(compileProjectFirst(s.project, "cobalt lighting pass", { graph: "mygame" }, { home: s.home, project: "mygame" }));
    assert.match(out, /\[graph:home\][^\n]*Harbor temple/);
    assert.doesNotMatch(out, /another game/);
  } finally {
    s.close();
  }
});

test("project tags match by slug, so case, spacing and a disambiguation suffix do not matter", () => {
  assert.equal(projectTagMatches("MyGame", "mygame"), true);
  assert.equal(projectTagMatches("Block Crawlers", "block-crawlers"), true);
  assert.equal(projectTagMatches("game", "game-1a2b3c"), true);
  assert.equal(projectTagMatches("default", "mygame"), false);
  assert.equal(projectTagMatches("my", "mygame"), false);
});

function fixture() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "recall-home-fallback-")));
  const env: NodeJS.ProcessEnv = { RECALL_HOME: join(dir, "recall-home"), HOME: join(dir, "home"), RECALL_AUTO_PROJECT: "0" };
  mkdirSync(env.HOME!, { recursive: true });
  const registry = join(env.RECALL_HOME!, "db", "registry.sqlite3");
  const root = join(dir, "work", "game");
  mkdirSync(root, { recursive: true });
  const project = registerProject({ slug: "game", root }, NOW, registry);
  mkdirSync(join(env.RECALL_HOME!, "db"), { recursive: true });
  const seed = (path: string, cells: Cell[]) => {
    const s = new SqliteStore(path);
    for (const c of cells) s.put(c);
    s.close();
  };
  seed(project.dbPath, [cell("Lobby stances use nine clips", "default")]);
  seed(homeDbPath(env), [cell("Kraken boss arena needs a second exit", "game"), cell("Kraken boss arena elsewhere", "other")]);
  const cli = (argv: string[]) => {
    let stdout = "";
    const code = runCli(argv, { cwd: root, env, stdout: t => { stdout += t; }, stderr: () => {} });
    return { code, stdout };
  };
  return { dir, env, root, project, cli, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("recall compile in a project folder falls back to tagged home cells; --no-home-fallback turns it off", () => {
  const f = fixture();
  try {
    const on = f.cli(["compile", "kraken boss arena"]);
    assert.equal(on.code, 0);
    assert.match(on.stdout, /\[graph:home\][^\n]*second exit/);
    assert.doesNotMatch(on.stdout, /Kraken boss arena elsewhere/);
    const off = f.cli(["compile", "kraken boss arena", "--no-home-fallback"]);
    assert.doesNotMatch(off.stdout, /second exit/);
  } finally {
    f.cleanup();
  }
});

test("recall_compile on a project graph falls back the same way; on the home graph it does not label", () => {
  const f = fixture();
  try {
    const store = new SqliteStore(f.project.dbPath);
    const router = new McpGraphRouter(store, { dbPath: f.project.dbPath, project: "game" }, f.env);
    try {
      const call = (args: Record<string, unknown>) => {
        const r = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall_compile", arguments: args } }, store, router.context());
        return (r as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
      };
      assert.match(call({ task: "kraken boss arena" }), /\[graph:home\][^\n]*second exit/);
      const home = call({ task: "kraken boss arena", graph: "home" });
      assert.match(home, /second exit/);
      assert.doesNotMatch(home, /\[graph:home\]/);
    } finally {
      router.close();
      store.close();
    }
  } finally {
    f.cleanup();
  }
});

test("recall project import-home copies home cells tagged with the project, dry run first", () => {
  const f = fixture();
  try {
    const run = (argv: string[]) => {
      let stdout = "";
      const code = runCli(argv, { cwd: f.dir, env: f.env, stdout: t => { stdout += t; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };
    const titles = () => {
      const s = new SqliteStore(f.project.dbPath);
      try {
        return s.active().map(c => c.title).sort();
      } finally {
        s.close();
      }
    };
    const dry = run(["project", "import-home", "game"]);
    assert.equal(dry.code, 0);
    assert.equal(dry.json.dryRun, true);
    assert.equal(dry.json.created, 1);
    assert.deepEqual(dry.json.tags, ["game"]);
    assert.deepEqual(titles(), ["Lobby stances use nine clips"]);
    const applied = run(["project", "import-home", "game", "--apply"]);
    assert.equal(applied.json.created, 1);
    assert.deepEqual(titles(), ["Kraken boss arena needs a second exit", "Lobby stances use nine clips"]);
    assert.equal(run(["project", "import-home", "game", "--apply"]).json.created, 0);
  } finally {
    f.cleanup();
  }
});

test("a home:<key> id from a fallback packet expands from the project folder with cell show and impact", () => {
  const f = fixture();
  try {
    const packet = f.cli(["compile", "kraken boss arena"]).stdout;
    const id = /\[obs:(home:[0-9a-f-]{36})\]/.exec(packet)?.[1];
    assert.ok(id, packet);
    const shown = f.cli(["cell", "show", id!]);
    assert.equal(shown.code, 0);
    assert.equal(JSON.parse(shown.stdout).cell.title, "Kraken boss arena needs a second exit");
    const impact = f.cli(["impact", id!]);
    assert.equal(impact.code, 0);
    assert.equal(JSON.parse(f.cli(["where"]).stdout).slug, "game");
  } finally {
    f.cleanup();
  }
});
