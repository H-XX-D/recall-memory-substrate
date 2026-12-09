// Request-scoped MCP graph routing. Only registered graph names are accepted;
// callers cannot turn a tool argument into an arbitrary filesystem path.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { FederatedReadStore } from "./federated-store.js";
import { findProjectForCwd, localGraphPaths, listProjects, projectRouteDir, registryDbPath } from "./routing.js";
import { SqliteStore } from "./store.js";
import { scopeStore } from "./scoped-store.js";
import type { McpGraphRoute, McpRequestContext, McpRoutingInfo } from "./mcp-server.js";

export class McpGraphRouter {
  private readonly opened = new Map<string, SqliteStore>();
  readonly defaultRouting: McpRoutingInfo;

  constructor(
    private readonly defaultStore: SqliteStore,
    private readonly route: { dbPath: string; project?: string },
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.opened.set(resolve(route.dbPath), defaultStore);
    const matching = this.catalog().find(entry => resolve(entry.databasePath) === resolve(route.dbPath));
    this.defaultRouting = {
      graph: matching?.graph ?? "@default", databasePath: route.dbPath,
      ...(route.project ? { project: route.project } : {}), readOnly: false,
    };
  }

  context(integrityGate = false): McpRequestContext {
    return {
      project: this.route.project, integrityGate, routing: this.defaultRouting,
      resolveGraph: graph => this.select(graph),
      listGraphs: query => this.discover(query),
    };
  }

  select(graph: string): McpGraphRoute {
    if (graph === "@default") return { store: scopeStore(this.defaultStore, this.defaultRouting.graph), routing: this.defaultRouting };
    const catalog = this.catalog();
    if (graph === "*") {
      const members = catalog.filter(entry => entry.available).map(entry => ({
        graph: entry.graph, store: this.open(entry.databasePath),
      }));
      return {
        store: new FederatedReadStore(members),
        routing: { graph: "*", readOnly: true, members: members.map(m => m.graph) },
      };
    }
    const target = catalog.find(entry => entry.graph === graph);
    if (!target) throw new Error(`Unknown Recall graph: ${graph}; use recall_graphs to discover selectors`);
    if (!target.available) throw new Error(`Recall graph ${graph} is registered but its database is missing; restore or initialize it explicitly`);
    return { store: scopeStore(this.open(target.databasePath), target.graph), routing: {
      graph: target.graph, databasePath: target.databasePath,
      ...(target.project ? { project: target.project } : {}), readOnly: false,
    } };
  }

  close(): void {
    for (const store of this.opened.values()) if (store !== this.defaultStore) store.close();
    this.opened.clear();
  }

  private open(path: string): SqliteStore {
    const key = resolve(path);
    let store = this.opened.get(key);
    if (!store) {
      store = new SqliteStore(path);
      this.opened.set(key, store);
    }
    return store;
  }

  private discover(query: Record<string, unknown>) {
    for (const name of ["cwd", "query"]) {
      if (query[name] !== undefined && typeof query[name] !== "string") throw new Error(`${name} must be a string`);
    }
    const limit = query.limit ?? 30, offset = query.offset ?? 0;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be an integer between 1 and 100");
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer");
    const catalog = this.catalog();
    const project = typeof query.cwd === "string"
      ? findProjectForCwd(projectRouteDir(query.cwd), listProjects(registryDbPath(this.environment))) : undefined;
    const recommended = typeof query.cwd === "string"
      ? catalog.find(entry => project ? resolve(entry.databasePath) === resolve(project.dbPath) : entry.graph === "home") : undefined;
    const needle = String(query.query ?? "").normalize("NFKC").toLowerCase();
    const matches = catalog.filter(entry => [entry.graph, entry.project, entry.rootPath, entry.description]
      .some(value => value?.normalize("NFKC").toLowerCase().includes(needle)))
      .sort((a, b) => Number(b.available) - Number(a.available) || a.graph.localeCompare(b.graph));
    return {
      default: this.defaultRouting, ...(recommended ? { recommended } : {}),
      graphs: matches.slice(offset, offset + limit),
      inventory: { total: catalog.length, available: catalog.filter(e => e.available).length, matched: matches.length, offset, limit,
        nextOffset: offset + limit < matches.length ? offset + limit : null },
      union: { graph: "*", readOnly: true },
    };
  }

  private catalog() {
    const registry = registryDbPath(this.environment);
    const projects = new Map(listProjects(registry).map(p => [resolve(p.dbPath), p]));
    return localGraphPaths(this.environment, registry).map(entry => {
      const project = entry.graph === "home" ? undefined : projects.get(resolve(entry.path));
      return {
        graph: entry.graph, databasePath: entry.path, available: existsSync(entry.path),
        ...(project ? { project: project.slug, rootPath: project.rootPath, description: project.description } : {}),
      };
    });
  }
}
