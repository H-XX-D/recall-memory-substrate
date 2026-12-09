// v5 MCP server: a hand-rolled JSON-RPC-2.0-over-stdio dispatcher (mirrors the
// shipped recall MCP, no SDK). handleMcpRequest is the pure, testable core; the
// stdio readline loop is thin glue in mcp-cli.ts. Twenty-one tools: recall_status,
// recall_search, recall_compile, recall_cell, recall_write, recall_semantic,
// recall_ref, recall_page, recall_hyperedge_add, recall_hyperedge_show,
// recall_hyperedge_list, recall_dag_analyze, recall_program_run,
// recall_program_runs, recall_eval_run, recall_subgraph, recall_health,
// recall_storage, recall_graphs. The daemon/operator tick runs from the Stop hook, not here.
import { analyzeMemory, memoryHealthToProposal } from "./analysis.js";
import { summarizeMemoryHealth } from "./health-summary.js";
import { compileContext, formatContextPacket } from "./compile.js";
import { compileProjectFirst } from "./home-fallback.js";
import { cellExpansionView, inspectCell, resolveCell } from "./cell-context.js";
import { actorCalibrationFactor } from "./actors.js";
import { admit } from "./admission.js";
import { buildWriteGuidance } from "./guidance.js";
import { semanticSearch } from "./semantic.js";
import { resolveCellReference, cellReferenceView } from "./references.js";
import { getRecallPage } from "./pages.js";
import type { PageName, PageFilter } from "./pages.js";
import { addHyperedge, type HyperedgeInput } from "./hyperedges.js";
import { analyzeDagOverlay } from "./dag.js";
import { dagAnalysisToKeyedProposals, deriveAdmit, memoryHealthDerivationKey } from "./derivation.js";
import { renderDeltasCsv, valueSeries } from "./deltas.js";
import { runProgramCell } from "./programs.js";
import { runAndRecordEval, runEvalAndDerive } from "./evals.js";
import { subgraphCells, type SubgraphFilter } from "./subgraph.js";
import type { AdmissionResult, Store, WriteProposal } from "./types.js";
import { WRITE_TEMPLATE } from "./template.js";
import type { SqliteStore } from "./store.js";

type JsonRpcId = string | number;
export interface JsonRpcRequest {
  jsonrpc?: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: Record<string, unknown>;
}
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpRequestContext {
  project?: string;
  integrityGate?: boolean;
  routing?: McpRoutingInfo;
  resolveGraph?: (graph: string) => McpGraphRoute;
  listGraphs?: (query: Record<string, unknown>) => unknown;
}

export interface McpRoutingInfo {
  graph: string;
  project?: string;
  databasePath?: string;
  readOnly: boolean;
  members?: string[];
}

export interface McpGraphRoute {
  store: Store;
  routing: McpRoutingInfo;
}

const SERVER_NAME = "recall";
const SERVER_VERSION = "0.12.1";
const PROTOCOL_VERSION = "2024-11-05";

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });
const stringArray = { type: "array", items: { type: "string" } };
const WRITE_TOOL_PROPERTIES = {
  kind: { type: "string" }, title: { type: "string" }, body: { type: "string" }, confidence: { type: "number" },
  owner: { type: "string" }, summary: { type: "string" },
  topics: stringArray, entities: stringArray, lifecycle: stringArray,
  quality: stringArray, subject: stringArray,
  edges: { type: "array", items: { type: "object", properties: {
    relation: { type: "string", enum: ["supports", "contradicts", "supersedes", "derived_from", "depends_on", "concerns"] },
    target: { type: "string" }, weight: { type: "number" },
  }, required: ["relation", "target"], additionalProperties: false } },
  sourceRefs: stringArray, uncertainty: { type: "number" }, concern: { type: "number" },
  operation: { type: "string", enum: ["create", "update", "supersede", "link", "annex"] },
  origin: { type: "string", enum: ["human", "llm", "daemon", "connector", "program", "external"] },
  verification: { type: "string", enum: ["unverified", "checked", "tested", "external"] },
  sensitivity: { type: "string", enum: ["public", "private", "secret"] },
  stability: { type: "string", enum: ["ephemeral", "volatile", "stable"] },
  expiresAt: nullable({ type: "string" }), reverifyAfter: nullable({ type: "string" }),
  flags: { type: "object" }, props: { type: "object" }, value: nullable({ type: "number" }),
  programs: stringArray, hyperedges: { type: "array" },
  project: { type: "string" }, tenant: { type: "string" },
  suggestPrograms: { type: "boolean" },
} as const;

export const TOOLS = [
  { name: "recall_status", description: "Graph counts and lexical backend.", inputSchema: { type: "object", properties: {} } },
  { name: "recall_search", description: "Lexical search; returns id, kind, title, score.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] } },
  { name: "recall_compile", description: "Compile a budgeted context packet for a task. On a project graph, home cells are added (labelled [graph:home]) only when the project graph has nothing relevant; homeFallback:false turns that off.", inputSchema: { type: "object", properties: { task: { type: "string" }, words: { type: "number" }, health: { type: "boolean" }, inlineRefs: { type: "boolean" }, refParams: { type: "boolean" }, homeFallback: { type: "boolean" } }, required: ["task"] } },
  { name: "recall_cell", description: "Expand one cell by id, prefix, handle, or address, with provenance and paginated relationship summaries. Add #field.path to retrieve only that exact field; summary:true omits the body.", inputSchema: { type: "object", properties: { idOrAddress: { type: "string" }, summary: { type: "boolean" }, neighborLimit: { type: "integer", minimum: 1, maximum: 100 }, neighborOffset: { type: "integer", minimum: 0 } }, required: ["idOrAddress"] } },
  { name: "recall_write_template", description: "Return the complete admission-firewall authoring template. Use it before rich writes to inspect every supported WriteProposal field and constraint.", inputSchema: { type: "object", properties: {} } },
  { name: "recall_write", description: "Admit a durable write through the one admission gate. In integrity mode every authorable primitive is required (use null only when genuinely not applicable), and edges must contain at least one honest resolvable connection. Never fabricate a write or edge; use the explicit no-write turn receipt when no durable outcome exists.", inputSchema: { type: "object", properties: WRITE_TOOL_PROPERTIES, required: ["kind", "title", "body", "confidence"] } },
  { name: "recall_semantic", description: "Semantic (vector) search; returns key, handle, title, score, backend.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" }, minScore: { type: "number" } }, required: ["query"] } },
  { name: "recall_ref", description: "Resolve a cell reference (handle#field.path) to the addressed value.", inputSchema: { type: "object", properties: { reference: { type: "string" } }, required: ["reference"] } },
  { name: "recall_page", description: "Return a curated kind-filtered page view (reflections, objectives, workbench, witnesses, handoffs, team-metrics, agent-profile, user-profile, index).", inputSchema: { type: "object", properties: { name: { type: "string" }, project: { type: "string" }, topics: { type: "array", items: { type: "string" } }, since: { type: "string" }, limit: { type: "number" } }, required: ["name"] } },
  { name: "recall_hyperedge_add", description: "Create a hyperedge grouping cell members under a kind and title.", inputSchema: { type: "object", properties: { kind: { type: "string" }, title: { type: "string" }, members: { type: "array" }, metadata: { type: "object" } }, required: ["kind", "title", "members"] } },
  { name: "recall_hyperedge_show", description: "Expand one hyperedge by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "recall_hyperedge_list", description: "List hyperedges, optionally filtered to those containing a given cell.", inputSchema: { type: "object", properties: { limit: { type: "number" }, forCell: { type: "string" } } } },
  { name: "recall_dag_analyze", description: "Analyze a DAG overlay for cycles and holonomy witnesses; with derive:true, admit keyed derived writes and report accepted/duplicate/rejected counts.", inputSchema: { type: "object", properties: { id: { type: "string" }, derive: { type: "boolean" } }, required: ["id"] } },
  { name: "recall_program_run", description: "Run a standing program cell by key or handle; with derive:true, admit its witness as a keyed derived write.", inputSchema: { type: "object", properties: { key: { type: "string" }, derive: { type: "boolean" } }, required: ["key"] } },
  { name: "recall_program_runs", description: "List program run history, optionally filtered to one program key or handle.", inputSchema: { type: "object", properties: { key: { type: "string" }, limit: { type: "number" } } } },
  { name: "recall_eval_run", description: "Run the default model-free eval suite; with derive:true, admit its witness as a keyed derived write (day-bucketed per project).", inputSchema: { type: "object", properties: { derive: { type: "boolean" }, project: { type: "string" } } } },
  { name: "recall_subgraph", description: "Tag-composed retrieval over active cells (AND across kinds/project/topics/entities/since; every listed value within an array family required), newest-updated first.", inputSchema: { type: "object", properties: { kinds: { type: "array", items: { type: "string" } }, project: { type: "string" }, topics: { type: "array", items: { type: "string" } }, entities: { type: "array", items: { type: "string" } }, since: { type: "string" }, limit: { type: "number" } } } },
  { name: "recall_deltas", description: "Numeric value series with deltas: walks a cell's supersede lineage (or a topic's readings) oldest-first; csv:true returns CSV text.", inputSchema: { type: "object", properties: { target: { type: "string" }, topic: { type: "boolean" }, csv: { type: "boolean" }, limit: { type: "number" } }, required: ["target"] } },
  { name: "recall_health", description: "Analyze all active records. Defaults to a compact summary with complete finding counts and up to eight examples per category; detail:full returns the full audit report. Distinguishes contradictions, concerns and missing/ambiguous targets. derive:true admits a day-bucketed witness based on the complete analysis.", inputSchema: { type: "object", properties: { derive: { type: "boolean" }, detail: { type: "string", enum: ["summary", "full"], default: "summary" } } } },
  { name: "recall_storage", description: "Storage stats: database path/bytes (including WAL sidecars), per-table row counts, average and maximum cell size.", inputSchema: { type: "object", properties: {} } },
  { name: "recall_graphs", description: "Discover graph selectors and actual database paths. cwd recommends the deepest registered project; query filters the paginated inventory. Use graph on other tools; * is a read-only union.", inputSchema: { type: "object", properties: { cwd: { type: "string" }, query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0 } } } },
] as const;

export function handleMcpRequest(
  request: JsonRpcRequest,
  store: Store,
  context: McpRequestContext = {},
): JsonRpcResponse | undefined {
  const id = request.id;
  if (id === undefined || id === null) return undefined; // a notification gets no response
  try {
    if (typeof request.method !== "string") return err(id, -32600, "method must be a string");
    switch (request.method) {
      case "initialize":
        return ok(id, {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          capabilities: { tools: {} },
          instructions: "Compile task-specific context before substantial work; expand stable IDs for exact evidence and check conflicts. "
            + (context.resolveGraph ? "Use recall_graphs with cwd and a small limit to discover the intended graph, then pass graph on reads and writes. project is metadata/filtering, not database routing. graph:* is read-only. Check write routing receipts; qualified IDs must agree with a selected local graph. " : "This embedding uses its supplied store; use its configured scope. ")
            + "Save durable, source-grounded outcomes through recall_write; supersede prior cells when correcting them. Never put secrets in normal memory.",
        });
      case "tools/list":
        return ok(id, { tools: toolsForContext(context) });
      case "tools/call": {
        const name = stringParam(request.params, "name");
        const { graph, ...args } = recordParam(request.params, "arguments");
        if (!TOOLS.some(tool => tool.name === name)) throw new Error(`Unknown tool: ${name}`);
        let target = context.routing && context.resolveGraph ? context.resolveGraph("@default").store : store;
        let selected = context;
        if (graph !== undefined) {
          if (typeof graph !== "string" || graph.trim() === "") throw new Error("graph must be a non-empty selector from recall_graphs");
          if (name === "recall_graphs") throw new Error("recall_graphs lists routing without a graph selector");
          if (!context.resolveGraph) throw new Error("Graph selection is unavailable in this embedding; configure an MCP graph router");
          const route = context.resolveGraph(graph.trim());
          target = route.store;
          selected = { ...context, project: route.routing.project, routing: route.routing };
        }
        if (selected.routing?.readOnly && !supportsReadUnion(name, args)) {
          throw new Error(`The read union cannot run ${name}; select a specific local graph from recall_graphs`);
        }
        return ok(id, {
          content: [{ type: "text", text: callTool(name, args, target, selected) }],
          ...(selected.routing ? { _meta: { "recall/routing": selected.routing } } : {}),
        });
      }
      default:
        return err(id, -32601, `Unknown method: ${request.method}`);
    }
  } catch (e) {
    return err(id, -32000, e instanceof Error ? e.message : String(e));
  }
}

function callTool(
  name: string,
  args: Record<string, unknown>,
  store: Store,
  context: McpRequestContext,
): string {
  switch (name) {
    case "recall_status":
      return JSON.stringify({ ...store.stats(), ...(context.routing ? { routing: context.routing } : {}) });
    case "recall_graphs":
      return JSON.stringify(context.listGraphs?.(args) ?? { default: context.routing ?? null, graphs: [], message: "Graph discovery is unavailable in this embedding" });
    case "recall_write_template":
      return JSON.stringify({ schemaVersion: "recall.write.v5", template: WRITE_TEMPLATE });
    case "recall_search": {
      const query = String(args.query ?? "");
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const hits = store.search(query, { limit }).map((h) => ({
        id: h.cell.key,
        kind: h.cell.kind,
        title: h.cell.title,
        score: round2(h.score),
      }));
      return JSON.stringify(hits);
    }
    case "recall_compile": {
      const task = String(args.task ?? args.objective ?? "");
      const words = typeof args.words === "number" ? args.words : 900;
      const compileOpts = {
        scope: context.routing?.graph,
        budgetWords: words,
        includeHealth: args.health !== false,
        inlineReferenceValues: args.inlineRefs === true,
        includeReferenceParameters: args.refParams === true,
      };
      // Project first: a project graph borrows from home only when it has
      // nothing relevant, and the borrowed lines are labelled [graph:home].
      const routing = context.routing;
      const projectGraph = routing && routing.project && routing.graph !== "home" && routing.graph !== "*" && !routing.members
        && context.resolveGraph && process.env.RECALL_HOME_FALLBACK?.trim() !== "0" && args.homeFallback !== false;
      if (projectGraph) {
        let home: Store | undefined;
        try {
          home = context.resolveGraph!("home").store;
        } catch {
          home = undefined;
        }
        if (home) {
          return formatContextPacket(compileProjectFirst(store, task, { ...compileOpts, graph: routing!.graph }, { home, project: routing!.project! }));
        }
      }
      return formatContextPacket(compileContext(store, task, compileOpts));
    }
    case "recall_cell": {
      const ref = String(args.idOrAddress ?? args.id ?? "");
      const inspected = inspectCell(store, ref);
      const c = inspected.cell;
      const view = cellExpansionView(inspected, {
        summary: args.summary === true,
        neighborLimit: typeof args.neighborLimit === "number" ? args.neighborLimit : undefined,
        neighborOffset: typeof args.neighborOffset === "number" ? args.neighborOffset : undefined,
      });
      // Retrieval bump: an agent pulling a cell into context is attention.
      // SqliteStore-only, so it is a no-op on any read-only store.
      if ("touchSalience" in store) {
        (store as SqliteStore).touchSalience(c.key, new Date().toISOString());
      }
      return JSON.stringify(view);
    }
    case "recall_write": {
      const proposal = toProposal(args, context.project);
      if (args.value === null && !context.integrityGate) delete proposal.value;
      // Derive the actor's standing calibration factor from this store's history
      // before R1 folds it into effective. Neutral until >= 3 resolved outcomes.
      const calibrationFactor = actorCalibrationFactor(store, proposal.owner ?? "claude-code");
      const r = admit(proposal, { store, calibrationFactor, integrityGate: context.integrityGate });
      const suggest = args.suggestPrograms === false ? false : args.suggestPrograms === true ? true : process.env.RECALL_SUGGEST_PROGRAMS !== "0";
      const guidance = r.accepted && r.cell ? buildWriteGuidance(store, r.cell, r, { suggestPrograms: suggest }) : undefined;
      return JSON.stringify({
        accepted: r.accepted,
        id: r.cell?.key,
        ...(context.routing ? { routing: context.routing } : {}),
        issues: r.issues,
        warnings: r.warnings,
        attenuations: r.attenuations,
        ...(guidance ? { guidance } : {}),
      });
    }
    case "recall_semantic": {
      const query = String(args.query ?? "");
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const minScore = typeof args.minScore === "number" ? args.minScore : undefined;
      const hits = semanticSearch(query, store, { limit, minScore }).map((h) => ({
        key: h.cell.key,
        handle: h.cell.handle,
        title: h.cell.title,
        score: round2(h.score),
        backend: h.backend,
      }));
      return JSON.stringify(hits);
    }
    case "recall_ref": {
      const reference = String(args.reference ?? "");
      const res = resolveCellReference(reference, store);
      if (res.cell !== null) {
        const view = cellReferenceView(res.cell, reference);
        return JSON.stringify({ targetId: view.targetId, handle: view.handle, path: view.path, value: view.value, resolved: true });
      }
      return JSON.stringify({ targetId: res.targetId, resolved: false });
    }
    case "recall_page": {
      const pageName = String(args.name ?? "");
      const validNames: PageName[] = [
        "index", "reflections", "objectives", "workbench", "witnesses",
        "handoffs", "team-metrics", "agent-profile", "user-profile",
      ];
      if (!validNames.includes(pageName as PageName)) {
        return JSON.stringify({ error: `unknown page: ${pageName}` });
      }
      const filter: PageFilter = {};
      if (typeof args.project === "string") filter.project = args.project;
      if (Array.isArray(args.topics)) filter.topics = args.topics as string[];
      if (typeof args.since === "string") filter.since = args.since;
      if (typeof args.limit === "number") filter.limit = args.limit;
      const page = getRecallPage(pageName as PageName, store, filter);
      return JSON.stringify(page);
    }
    case "recall_hyperedge_add": {
      const input: HyperedgeInput = {
        kind: String(args.kind ?? ""),
        title: String(args.title ?? ""),
        members: Array.isArray(args.members) ? (args.members as HyperedgeInput["members"]) : [],
        metadata: args.metadata && typeof args.metadata === "object" ? (args.metadata as Record<string, unknown>) : undefined,
      };
      const hyperedge = addHyperedge(store, input);
      return JSON.stringify(hyperedge);
    }
    case "recall_hyperedge_show": {
      const id = String(args.id ?? "");
      const hyperedge = store.getHyperedge(id);
      if (!hyperedge) return JSON.stringify({ error: `unknown hyperedge: ${id}` });
      return JSON.stringify(hyperedge);
    }
    case "recall_hyperedge_list": {
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const forCell = typeof args.forCell === "string" ? args.forCell : undefined;
      const hyperedges = forCell ? store.hyperedgesForCell(forCell, limit) : store.listHyperedges(limit);
      return JSON.stringify(hyperedges);
    }
    case "recall_dag_analyze": {
      const id = String(args.id ?? "");
      const overlay = store.getDagOverlay(id);
      if (!overlay) return JSON.stringify({ error: `unknown dag overlay: ${id}` });
      const analysis = analyzeDagOverlay(overlay);
      if (args.derive !== true) return JSON.stringify({ analysis });
      const now = new Date().toISOString();
      const results = dagAnalysisToKeyedProposals(analysis, { project: context.project }).map((kp) =>
        deriveAdmit(store, kp.proposal, kp.key, now),
      );
      return JSON.stringify({ analysis, derived: summarizeDerived(results) });
    }
    case "recall_program_run": {
      const key = String(args.key ?? "");
      const program = resolveCell(store, key);
      if (!program) return JSON.stringify({ error: `unknown program: ${key}` });
      const now = new Date().toISOString();
      const { run, derived } = runProgramCell(store, program, now, { derive: args.derive === true });
      return JSON.stringify({
        id: run.id,
        operation: run.operation,
        tripped: run.output.tripped,
        witness: run.output.witness?.title,
        derived: derived
          ? { accepted: derived.accepted, duplicateOf: derived.duplicateOf }
          : undefined,
      });
    }
    case "recall_program_runs": {
      if (!("listProgramRuns" in store)) {
        return JSON.stringify({ error: "program run history is unavailable on this store" });
      }
      const key = typeof args.key === "string" ? args.key : undefined;
      const programKey = key ? resolveCell(store, key)?.key : undefined;
      if (key && !programKey) return JSON.stringify({ error: `unknown program: ${key}` });
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const runs = (store as SqliteStore).listProgramRuns({ programKey, limit });
      return JSON.stringify(
        runs.map((run) => ({
          id: run.id,
          operation: run.operation,
          tripped: run.output.tripped,
          witness: run.output.witness?.title,
        })),
      );
    }
    case "recall_eval_run": {
      const derive = args.derive === true;
      const now = new Date();
      if (derive) {
        const project = typeof args.project === "string" ? args.project : context.project;
        const { result, derived } = runEvalAndDerive(store, undefined, now, {
          project,
        });
        return JSON.stringify({
          name: result.name,
          passed: result.passed,
          score: result.score,
          cases: result.cases.map((c) => ({ name: c.name, passed: c.passed })),
          derived: { accepted: derived.accepted, duplicateOf: derived.duplicateOf },
        });
      }
      const result = runAndRecordEval(store, undefined, now);
      return JSON.stringify({
        name: result.name,
        passed: result.passed,
        score: result.score,
        cases: result.cases.map((c) => ({ name: c.name, passed: c.passed })),
      });
    }
    case "recall_subgraph": {
      const filter: SubgraphFilter = {};
      if (Array.isArray(args.kinds)) filter.kinds = args.kinds as SubgraphFilter["kinds"];
      if (typeof args.project === "string") filter.project = args.project;
      if (Array.isArray(args.topics)) filter.topics = args.topics as string[];
      if (Array.isArray(args.entities)) filter.entities = args.entities as string[];
      if (typeof args.since === "string") filter.since = args.since;
      if (typeof args.limit === "number") filter.limit = args.limit;
      const cells = subgraphCells(store, filter).map((c) => ({
        key: c.key,
        handle: c.handle,
        kind: c.kind,
        title: c.title,
        updatedAt: c.updatedAt,
      }));
      return JSON.stringify(cells);
    }
    case "recall_deltas": {
      const target = String(args.target ?? "");
      if (target === "") throw new Error("missing string param: target");
      const rows = valueSeries(store, target, {
        topic: args.topic === true,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      });
      if (args.csv === true) return renderDeltasCsv(rows);
      return JSON.stringify({ rows });
    }
    case "recall_health": {
      if (args.detail !== undefined && args.detail !== "summary" && args.detail !== "full") {
        throw new Error("recall_health detail must be summary or full");
      }
      const now = new Date();
      const report = analyzeMemory(store, now);
      const view = args.detail === "full" ? report : summarizeMemoryHealth(report);
      if (args.derive !== true) return JSON.stringify(view);
      const proposal = memoryHealthToProposal(report, { project: context.project });
      const derived = deriveAdmit(
        store,
        proposal,
        memoryHealthDerivationKey(now, context.project),
        now.toISOString(),
      );
      return JSON.stringify({ ...view, derived: { accepted: derived.accepted, duplicateOf: derived.duplicateOf } });
    }
    case "recall_storage": {
      if (!("storageStats" in store)) {
        return JSON.stringify({ error: "storage stats are unavailable on this store" });
      }
      return JSON.stringify((store as SqliteStore).storageStats());
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function toProposal(args: Record<string, unknown>, project?: string): WriteProposal {
  const proposal: Record<string, unknown> = {};
  for (const field of Object.keys(WRITE_TEMPLATE)) {
    if (Object.prototype.hasOwnProperty.call(args, field)) proposal[field] = args[field];
  }
  if (!("kind" in proposal)) proposal.kind = "";
  if (!("title" in proposal)) proposal.title = "";
  if (!("body" in proposal)) proposal.body = "";
  if (!("confidence" in proposal)) proposal.confidence = Number.NaN;
  if (project !== undefined) proposal.project = project;
  return proposal as unknown as WriteProposal;
}

function toolsForContext(context: McpRequestContext): readonly unknown[] {
  const required = Object.keys(WRITE_TEMPLATE);
  return TOOLS.map(tool => ({ ...tool, inputSchema: {
    ...tool.inputSchema,
    properties: { ...tool.inputSchema.properties, ...(!context.resolveGraph || tool.name === "recall_graphs" ? {} : {
      graph: { type: "string", description: "Database selector from recall_graphs. Omit for the startup route; @default selects it explicitly; * reads all existing registered graphs. project is a metadata/filter field, not a database selector." },
    }) },
    ...(context.integrityGate && tool.name === "recall_write" ? { required } : {}),
  } }));
}

function supportsReadUnion(name: string, args: Record<string, unknown>): boolean {
  if (name === "recall_health" || name === "recall_dag_analyze") return args.derive !== true;
  return new Set([
    "recall_status", "recall_search", "recall_compile", "recall_cell", "recall_ref",
    "recall_semantic", "recall_page", "recall_subgraph", "recall_deltas",
    "recall_hyperedge_show", "recall_hyperedge_list", "recall_write_template",
  ]).has(name);
}

function ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}
function err(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
function stringParam(params: Record<string, unknown> | undefined, key: string): string {
  const v = params?.[key];
  if (typeof v !== "string") throw new Error(`missing string param: ${key}`);
  return v;
}
function recordParam(params: Record<string, unknown> | undefined, key: string): Record<string, unknown> {
  const v = params?.[key];
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function summarizeDerived(results: AdmissionResult[]): { accepted: number; duplicates: number; rejected: number } {
  let accepted = 0;
  let duplicates = 0;
  let rejected = 0;
  for (const result of results) {
    if (!result.accepted) rejected += 1;
    else if (result.duplicateOf) duplicates += 1;
    else accepted += 1;
  }
  return { accepted, duplicates, rejected };
}
