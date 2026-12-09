#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// v5 MCP stdio server entry: JSON-RPC 2.0 over newline-delimited stdin/stdout.
// Thin glue over handleMcpRequest. DB resolution mirrors the CLI bin: --db,
// then --project via the registry, then RECALL_DB, then the deepest registered
// project for process.cwd() (registering the session folder when none covers
// it), then the RECALL_HOME-derived home local. The
// parent directory is created before opening so a cold start on a machine with
// no store directory works. Per-call graph selectors route through the registry;
// the startup route remains the default and the explicit union is read-only.
import { createInterface } from "node:readline";
import { stdin, stdout, stderr, env, argv, exit } from "node:process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { handleMcpRequest, type JsonRpcRequest } from "./mcp-server.js";
import { SqliteStore } from "./store.js";
import { McpGraphRouter } from "./mcp-routing.js";
import { ensureProjectForCwd, registryDbPath, resolveDbForSlug } from "./routing.js";

interface McpRoute {
  dbPath: string;
  project?: string;
}

function resolveRoute(
  args: string[],
  environment: NodeJS.ProcessEnv,
  workingDirectory: string,
): McpRoute {
  let db: string | undefined;
  let project: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--db" || arg === "--project") {
      const value = args[++i];
      if (value === undefined) {
        stderr.write(`recall-mcp: ${arg} requires a value\n`);
        exit(1);
      }
      if (arg === "--db") db = value;
      else project = value;
    }
  }
  if (db) return { dbPath: db };
  if (project) {
    const resolved = resolveDbForSlug(project, registryDbPath(environment));
    if (!resolved) {
      stderr.write(`recall-mcp: unknown project: ${project}\n`);
      exit(1);
    }
    return { dbPath: resolved, project };
  }
  // The session folder becomes its own project graph unless a registered
  // ancestor already covers it or it is excluded (home, volume roots, temp
  // roots). A git linked worktree is looked up at its main working tree, so it
  // joins the repository's project. RECALL_AUTO_PROJECT=0 keeps plain cwd routing.
  const routed = ensureProjectForCwd(workingDirectory, environment, registryDbPath(environment));
  return { dbPath: routed.dbPath, project: routed.project?.slug };
}

const route = resolveRoute(argv.slice(2), env, process.cwd());
mkdirSync(dirname(route.dbPath), { recursive: true });
const store = new SqliteStore(route.dbPath);
const router = new McpGraphRouter(store, route, env);

const rl = createInterface({ input: stdin });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let request: JsonRpcRequest;
  try {
    request = JSON.parse(t) as JsonRpcRequest;
  } catch {
    return; // ignore non-JSON lines
  }
  const response = handleMcpRequest(request, store, router.context(env.RECALL_INTEGRITY_GATE === "1"));
  if (response) stdout.write(JSON.stringify(response) + "\n");
});

// Close the databases on stdin EOF, then let Node drain pending stdout writes.
// Forcing process.exit() here can truncate a large JSON-RPC response mid-line.
rl.on("close", () => {
  router.close();
  store.close();
  process.exitCode = 0;
});
