import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { buildCell } from "./build.js";
import { embeddingForCell } from "./semantic.js";

test("secret-marked cells stay local even when a working HTTP embedding provider is configured", async () => {
  const calls = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const http = require("node:http");
    const calls = new Int32Array(workerData);
    const server = http.createServer((req, res) => {
      Atomics.add(calls, 0, 1);
      req.resume();
      res.end(JSON.stringify({ data: [{ embedding: [1, 0, 0] }] }));
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
  `, { eval: true, workerData: calls.buffer });
  const prior = process.env.RECALL_EMBEDDING_URL;
  const priorKey = process.env.RECALL_EMBEDDING_API_KEY;
  try {
    const [port] = await once(worker, "message");
    process.env.RECALL_EMBEDDING_URL = `http://127.0.0.1:${port}`;
    delete process.env.RECALL_EMBEDDING_API_KEY;
    const cell = buildCell({ kind: "ref", title: "Local credential reference", body: "Redacted test fixture", confidence: 0.6 });
    assert.equal(embeddingForCell(cell).dims, 3); // Positive control: HTTP works.
    cell.policy.sensitivity = "secret";
    assert.equal(embeddingForCell(cell).backend, "hash:v1");
    assert.equal(Atomics.load(calls, 0), 1);
  } finally {
    if (prior === undefined) delete process.env.RECALL_EMBEDDING_URL;
    else process.env.RECALL_EMBEDDING_URL = prior;
    if (priorKey === undefined) delete process.env.RECALL_EMBEDDING_API_KEY;
    else process.env.RECALL_EMBEDDING_API_KEY = priorKey;
    await worker.terminate();
  }
});
