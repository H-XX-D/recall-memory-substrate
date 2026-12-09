import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "./store.js";
import { buildCell } from "./build.js";
import { analyzeMemory } from "./analysis.js";
import { handleMcpRequest } from "./mcp-server.js";
import { runCli } from "./cli.js";

function fixture(path = ":memory:"): SqliteStore {
  const store = new SqliteStore(path);
  for (let i = 0; i < 12; i++) {
    const title = `Evidence ${i}: ${"long imported title ".repeat(100)}`;
    const cells = [
      buildCell({ kind: "bel", title, body: "A claim requiring review", confidence: 0.9, reverifyAfter: "2020-01-01T00:00:00Z" }, { key: `claim-${i}` }),
      buildCell({ kind: "rsk", title, body: "An operational concern", confidence: 0.9, edges: [{ relation: "concerns", target: `claim-${i}`, weight: -0.5 }] }, { key: `risk-${i}` }),
      buildCell({ kind: "ver", title, body: "Contrary evidence", confidence: 0.9, edges: [{ relation: "contradicts", target: `claim-${i}`, weight: -1 }] }, { key: `counter-${i}` }),
    ];
    for (const cell of cells) { cell.provenance.producedBy = `source-${cell.key}`; store.put(cell); }
  }
  return store;
}

function health(store: SqliteStore, args: Record<string, unknown> = {}): any {
  const response = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall_health", arguments: args } }, store);
  const result = response?.result as { content: { text: string }[]; isError?: boolean };
  assert.ok(!result.isError, result.content[0]?.text ?? "");
  return JSON.parse(result.content[0]!.text);
}

test("MCP health defaults to compact findings with complete counts and both challenge relations", () => {
  const store = fixture();
  try {
    const supporter = buildCell({ kind: "ver", title: "Supporting evidence", body: "Evidence in favor", confidence: 0.9, edges: [{ relation: "supports", target: "claim-0", weight: 1 }] }, { key: "supporter" });
    supporter.provenance.producedBy = "source-supporter";
    store.put(supporter);
    const full = analyzeMemory(store), summary = health(store);
    assert.equal(summary.detail, "summary");
    assert.equal(summary.stats.activeCells, 37);
    assert.equal(summary.provenance.totalCells, 37);
    assert.deepEqual(summary.findingCounts, { beliefs: 12, stale: 12, contradictions: 12, concerns: 12, unresolvedEdges: 0, criticalWarnings: full.criticalWarnings.length });
    assert.equal(summary.beliefs.length, 8);
    assert.equal(summary.stale.length, 8);
    assert.equal(summary.contradictions.filter((r: any) => r.relation === "contradicts").length, 8);
    assert.equal(summary.contradictions.filter((r: any) => r.relation === "concerns").length, 8);
    assert.equal(summary.omittedFindings.beliefs, 4);
    assert.equal(summary.omittedFindings.concerns, 4);
    assert.equal(summary.omittedFindings.producers, 29);
    assert.ok(full.criticalWarnings.some(warning => warning.message.length > 400));
    assert.ok(summary.criticalWarnings.every((warning: any) => warning.message.length <= 400));
    assert.ok(summary.beliefs.every((r: any) => store.get(r.key)), "displayed finding IDs remain expandable");
    assert.ok(JSON.stringify(summary).length < 20_000, "long imported titles and producer inventories must not flood routine tool output");
    assert.equal(analyzeMemory(store).beliefs[0]?.title, full.beliefs[0]?.title, "presentation must not mutate stored titles");
  } finally { store.close(); }
});

test("MCP full health retains all findings and original titles for audits", () => {
  const store = fixture();
  try {
    const report = health(store, { detail: "full" });
    assert.equal(report.beliefs.length, 12);
    assert.equal(report.contradictions.length, 24);
    assert.equal(Object.keys(report.provenance.byProducer).length, 36);
    assert.equal(report.beliefs[0].title, store.get(report.beliefs[0].key)!.title);
    assert.equal(report.omittedFindings, undefined);
  } finally { store.close(); }
});

test("summary health derivation uses complete findings for its witness", () => {
  const store = fixture();
  try {
    const full = analyzeMemory(store), result = health(store, { derive: true });
    assert.equal(result.detail, "summary");
    assert.equal(result.derived.accepted, true);
    const witness = store.active().find(cell => cell.owner === "recall-maintenance");
    assert.ok(witness);
    assert.ok(witness.title.endsWith(`/${full.stale.length}/${full.contradictions.length} (pressured/stale/conflicts)`));
    assert.equal(JSON.parse(witness.body).provenance.totalCells, 36);
  } finally { store.close(); }
});

test("MCP health rejects an unknown detail mode instead of returning an unbounded report", () => {
  const store = new SqliteStore();
  try {
    const response = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall_health", arguments: { detail: "everything" } } }, store);
    assert.ok(response?.error);
    assert.match(response.error.message, /detail.*summary.*full/);
  } finally { store.close(); }
});

test("CLI health stays full by default and offers the compact view with and without derivation", () => {
  const directory = mkdtempSync(join(tmpdir(), "recall-health-summary-"));
  try {
    const database = join(directory, "health.sqlite3");
    fixture(database).close();
    const read = (args: string[]) => {
      let output = "", error = "";
      const code = runCli(["health", "--db", database, ...args], { now: "2026-09-23T12:00:00Z", stdout: text => { output += text; }, stderr: text => { error += text; } });
      assert.equal(code, 0, error);
      return JSON.parse(output);
    };
    assert.equal(read([]).beliefs.length, 12);
    const summary = read(["--summary"]);
    assert.equal(summary.beliefs.length, 8);
    assert.equal(summary.findingCounts.beliefs, 12);
    const derived = read(["--summary", "--derive"]);
    assert.equal(derived.derive.accepted, true);
    assert.equal(derived.report.beliefs.length, 8);
    assert.equal(derived.report.findingCounts.beliefs, 12);
    assert.equal(JSON.parse(derived.derive.cell.body).provenance.totalCells, 36);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
