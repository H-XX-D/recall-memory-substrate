import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildCell } from "./build.js";
import { registerProject } from "./routing.js";
import { SqliteStore } from "./store.js";
import { WRITE_TEMPLATE } from "./template.js";

const entry = process.env.RECALL_TEST_MCP_ENTRY ?? join(dirname(fileURLToPath(import.meta.url)), "mcp-cli.ts");
const tsx = import.meta.resolve("tsx");
const shared = "aaaaaaaa-1111-1111-1111-111111111111";
const call = (name: string, args: Record<string, unknown> = {}, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const data = (r: any) => JSON.parse(r.result.content[0].text);
const proposal = (title: string, extra: Record<string, unknown> = {}) => ({ kind: "obs", title, body: "Controlled routing evidence", confidence: 0.6, suggestPrograms: false, ...extra });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "recall-graph-routing-"));
  const home = join(dir, "recall");
  const registry = join(home, "db", "registry.sqlite3");
  // These cases test explicit graph selection from a home start, so the
  // session-folder auto-project (covered in auto-project.test.ts) is off.
  const env: NodeJS.ProcessEnv = { ...process.env, RECALL_HOME: home, RECALL_AUTO_PROJECT: "0" };
  for (const k of ["RECALL_DB", "RECALL_INTEGRITY_GATE", "RECALL_EMBEDDING_URL", "RECALL_EMBEDDING_API_KEY", "RECALL_EMBEDDING_MODEL"]) delete env[k];
  const paths: Record<string, string> = { home: join(home, "db", "home.sqlite3") };
  for (const graph of ["alpha", "beta"]) paths[graph] = registerProject({ slug: graph, root: join(dir, graph) }, undefined, registry).dbPath;
  for (const [graph, path] of Object.entries(paths)) {
    mkdirSync(dirname(path), { recursive: true });
    const s = new SqliteStore(path);
    s.put(buildCell({ kind: "obs", title: `${graph} cobalt evidence`, body: `${graph} exact content`, entities: [graph], confidence: 0.8 }, { key: shared }));
    s.close();
  }
  const launchArgs = ["--disable-warning=ExperimentalWarning", "--import", tsx, entry];
  return {
    dir, home, registry, paths, env, launchArgs,
    run(requests: unknown[], args: string[] = [], overrides: NodeJS.ProcessEnv = {}) {
      const r = spawnSync(process.execPath, [...launchArgs, ...args], { cwd: dir, env: { ...env, ...overrides }, input: requests.map(r => JSON.stringify(r)).join("\n") + "\n", encoding: "utf8", timeout: 30000 });
      assert.equal(r.status, 0, r.stderr || (r.error?.message ?? ""));
      return r.stdout.trim().split("\n").map(line => JSON.parse(line));
    },
    read(graph: string) { return new SqliteStore(paths[graph]!); },
    close() { rmSync(dir, { recursive: true, force: true }); },
  };
}

test("one MCP connection routes writes to selected graphs and reports their actual destinations", () => {
  const f = fixture();
  try {
    const r = f.run([
      call("recall_write", proposal("alpha routed result", { graph: "alpha", project: "misleading-tag" })),
      call("recall_write", proposal("beta routed result", { graph: "beta" })),
      call("recall_status"),
    ]);
    const a = data(r[0]), b = data(r[1]);
    assert.equal(a.accepted, true); assert.equal(b.accepted, true);
    assert.equal(a.routing.graph, "alpha"); assert.equal(a.routing.databasePath, f.paths.alpha);
    assert.equal(r[1].result._meta["recall/routing"].graph, "beta");
    assert.equal(data(r[2]).cells, 1);
    for (const [graph, id] of [["alpha", a.id], ["beta", b.id]]) {
      const s = f.read(graph!);
      try { assert.equal(s.get(id)?.scope.project, graph); assert.equal(s.stats().cells, 2); }
      finally { s.close(); }
    }
  } finally { f.close(); }
});

test("union read IDs expand in their graph and foreign qualifiers cannot resolve a colliding local ID", () => {
  const f = fixture();
  try {
    const r = f.run([
      call("recall_search", { graph: "*", query: "cobalt", limit: 10 }),
      call("recall_cell", { graph: "alpha", idOrAddress: `alpha:${shared}#body` }),
      call("recall_cell", { graph: "alpha", idOrAddress: `beta:${shared}#body` }),
      call("recall_ref", { graph: "alpha", reference: `recall://cell/beta/${shared}#body` }),
      call("recall_cell", { graph: "*", idOrAddress: `beta:${shared}#body` }),
    ]);
    assert.deepEqual(data(r[0]).map((h: any) => h.id).sort(), ["home", "alpha", "beta"].map(g => `${g}:${shared}`).sort());
    assert.equal(data(r[1]).requestedField.value, "alpha exact content");
    assert.ok(r[2].error); assert.equal(data(r[3]).resolved, false);
    assert.equal(data(r[4]).requestedField.value, "beta exact content");
  } finally { f.close(); }
});

test("unknown, missing, malformed and path-like selectors fail without fallback writes or new databases", () => {
  const f = fixture();
  try {
    const missing = registerProject({ slug: "missing", root: join(f.dir, "missing") }, undefined, f.registry);
    const r = f.run(["unknown", "missing", "../escaped", "", 4].map(graph => call("recall_write", proposal("must not land in home", { graph }))));
    assert.ok(r.every(row => row.error));
    assert.equal(existsSync(missing.dbPath), false);
    const home = f.read("home");
    try { assert.equal(home.stats().cells, 1); } finally { home.close(); }
  } finally { f.close(); }
});

test("local hyperedge membership filters accept same-graph qualified cell IDs", () => {
  const f = fixture();
  try {
    const r = f.run([
      call("recall_hyperedge_add", { graph: "alpha", kind: "bundle", title: "Qualified membership", members: [`alpha:${shared}`] }),
      call("recall_hyperedge_list", { graph: "alpha", forCell: `alpha:${shared}` }),
      call("recall_hyperedge_list", { graph: "alpha", forCell: `beta:${shared}` }),
    ]);
    assert.ok(r.every(row => !row.error));
    assert.equal(data(r[1]).length, 1);
    assert.deepEqual(data(r[2]), []);
  } finally { f.close(); }
});

test("union routing rejects every mutating tool, including non-derived program and evaluation runs", () => {
  const f = fixture();
  try {
    const r = f.run([
      call("recall_write", proposal("union must not write", { graph: "*" })),
      call("recall_hyperedge_add", { graph: "*", kind: "bundle", title: "forbidden", members: [] }),
      call("recall_program_run", { graph: "*", key: shared, derive: false }),
      call("recall_eval_run", { graph: "*", derive: false }),
      call("recall_health", { graph: "*", derive: true }),
      call("recall_dag_analyze", { graph: "*", id: shared, derive: true }),
      call("recall_cell", { graph: "*", idOrAddress: `home:${shared}` }),
    ]);
    for (const row of r.slice(0, 6)) assert.match(row.error?.message ?? "", /read union/i);
    assert.equal(data(r[6]).id, `home:${shared}`);
    for (const graph of ["home", "alpha", "beta"]) {
      const s = f.read(graph);
      try { assert.equal(s.stats().cells, 1); assert.equal(s.get(shared)?.scores.salience, 0.5); assert.equal(s.listEvalRuns().length, 0); }
      finally { s.close(); }
    }
  } finally { f.close(); }
});

test("project startup default, explicit home and @default stay distinct and compile includes scope within its budget", () => {
  const f = fixture();
  try {
    const r = f.run([
      call("recall_write", proposal("default beta write")),
      call("recall_write", proposal("explicit home write", { graph: "home" })),
      call("recall_status", { graph: "@default" }),
      call("recall_compile", { graph: "beta", task: "beta cobalt", words: 250, health: false }),
    ], ["--project", "beta"]);
    assert.equal(data(r[0]).routing.graph, "beta"); assert.equal(data(r[1]).routing.graph, "home");
    assert.equal(data(r[2]).routing.graph, "beta");
    const packet = r[3].result.content[0].text;
    assert.match(packet, /scope=beta/); assert.ok(packet.trim().split(/\s+/).length <= 250);
  } finally { f.close(); }
});

test("graph discovery exposes missing stores and reserved-name aliases without creating them", () => {
  const f = fixture();
  try {
    const reserved = registerProject({ slug: "home", root: join(f.dir, "project-home") }, undefined, f.registry);
    const r = data(f.run([call("recall_graphs")])[0]);
    assert.equal(r.default.graph, "home");
    assert.equal(r.graphs.find((g: any) => g.graph === "home").databasePath, f.paths.home);
    const alias = r.graphs.find((g: any) => g.project === reserved.slug);
    assert.notEqual(alias.graph, "home"); assert.equal(alias.available, false);
    assert.equal(alias.databasePath, reserved.dbPath); assert.equal(existsSync(reserved.dbPath), false);
  } finally { f.close(); }
});

test("graph selection is advertised separately from the strict admission envelope and cannot bypass it", () => {
  const f = fixture();
  try {
    const r = f.run([
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      call("recall_write", proposal("incomplete strict envelope", { graph: "alpha" })),
    ], [], { RECALL_INTEGRITY_GATE: "1" });
    for (const tool of r[0].result.tools) if (tool.name !== "recall_graphs") assert.equal(tool.inputSchema.properties.graph.type, "string");
    const schema = r[0].result.tools.find((t: any) => t.name === "recall_write").inputSchema;
    assert.deepEqual(new Set(schema.required), new Set(Object.keys(WRITE_TEMPLATE)));
    assert.equal(data(r[1]).accepted, false);
    const s = f.read("alpha"); try { assert.equal(s.stats().cells, 1); } finally { s.close(); }
  } finally { f.close(); }
});

test("same-graph qualified evidence is canonicalized and foreign evidence cannot be linked through a matching UUID", () => {
  const f = fixture();
  try {
    const r = f.run([
      call("recall_write", proposal("qualified correct edge", { graph: "alpha", edges: [{ relation: "derived_from", target: `alpha:${shared}` }] })),
      call("recall_write", proposal("qualified foreign edge", { graph: "alpha", edges: [{ relation: "derived_from", target: `beta:${shared}` }] })),
    ]);
    assert.equal(data(r[0]).accepted, true); assert.equal(data(r[1]).accepted, false);
    const s = f.read("alpha");
    try { assert.equal(s.get(data(r[0]).id)?.edgesOut[0]?.target, shared); assert.equal(s.stats().cells, 2); }
    finally { s.close(); }
  } finally { f.close(); }
});

test("a running MCP server discovers a newly registered project without reopening its connection", async () => {
  const f = fixture();
  const child = spawn(process.execPath, f.launchArgs, { cwd: f.dir, env: f.env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let pending: ((r: any) => void) | undefined;
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    while (buffer.includes("\n")) {
      const index = buffer.indexOf("\n"); const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (line.trim()) pending?.(JSON.parse(line));
    }
  });
  const request = (r: unknown) => new Promise<any>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("MCP response timeout")), 15000);
    pending = response => { clearTimeout(timeout); pending = undefined; resolve(response); };
    child.stdin.write(JSON.stringify(r) + "\n");
  });
  try {
    assert.ok(!data(await request(call("recall_graphs"))).graphs.some((g: any) => g.graph === "late"));
    const late = registerProject({ slug: "late", root: join(f.dir, "late") }, undefined, f.registry);
    const s = new SqliteStore(late.dbPath); s.close();
    const result = data(await request(call("recall_write", proposal("late registered evidence", { graph: "late" }))));
    assert.equal(result.accepted, true); assert.equal(result.routing.graph, "late");
    const check = new SqliteStore(late.dbPath);
    try { assert.equal(check.get(result.id)?.scope.project, "late"); } finally { check.close(); }
  } finally {
    child.stdin.end();
    await closed;
    f.close();
  }
});

test("graph discovery recommends cwd scope and bounds registry output", () => {
  const f = fixture();
  try {
    for (let i = 0; i < 35; i++) registerProject({ slug: `extra-${i}`, root: join(f.dir, `extra-${i}`) }, undefined, f.registry);
    const r = f.run([
      call("recall_graphs", { cwd: join(f.dir, "beta", "src"), limit: 1 }),
      call("recall_graphs", { query: "extra-", limit: 2, offset: 2 }),
      call("recall_graphs", { limit: -1 }),
    ]);
    const first = data(r[0]), second = data(r[1]);
    assert.equal(first.recommended.graph, "beta"); assert.equal(first.graphs.length, 1);
    assert.equal(first.inventory.total, 38); assert.equal(first.inventory.available, 3);
    assert.equal(first.inventory.nextOffset, 1);
    assert.equal(second.graphs.length, 2); assert.equal(second.inventory.matched, 35); assert.equal(second.inventory.nextOffset, 4);
    assert.ok(r[2].error);
  } finally { f.close(); }
});
