import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCell } from "./build.js";
import { SqliteStore } from "./store.js";

test("MCP drains large responses and following results before exiting on stdin EOF", () => {
  const directory = mkdtempSync(join(tmpdir(), "recall-mcp-output-"));
  try {
    const database = join(directory, "fixture.sqlite3");
    const body = "addressable evidence ".repeat(20_000) + "final-marker";
    const store = new SqliteStore(database);
    store.put(buildCell({ kind: "obs", title: "Large evidence record", body, confidence: 0.9 }, { key: "large" }));
    store.close();
    const entry = process.env.RECALL_TEST_MCP_ENTRY ?? join(dirname(fileURLToPath(import.meta.url)), "mcp-cli.ts");
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall_cell", arguments: { idOrAddress: "large#body" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "recall_status", arguments: {} } },
    ];
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", import.meta.resolve("tsx"), entry, "--db", database], {
      cwd: directory, env: { ...process.env, RECALL_HOME: join(directory, "home") }, encoding: "utf8", timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024, input: requests.map(request => JSON.stringify(request)).join("\n") + "\n",
    });
    assert.equal(result.status, 0, result.stderr || (result.error?.message ?? ""));
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines.length, 2, `Both responses must drain; received ${result.stdout.length} bytes`);
    const [first, second] = lines.map(line => JSON.parse(line));
    assert.equal(JSON.parse(first.result.content[0].text).requestedField.value, body);
    assert.equal(second.id, 2);
    assert.equal(JSON.parse(second.result.content[0].text).cells, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
