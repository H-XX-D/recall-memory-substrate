#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// R8 CLI surface over the implemented v5 core. Server, TUI, import adapters,
// and installer sync commands stay deferred; this is the npm/bin entry point.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { admit } from "./admission.js";
import { actorCalibrationFactor } from "./actors.js";
import {
  exportCellArchive,
  importAutoMemory,
  importCellArchive,
  importMem0,
  importZep,
  MAX_IMPORT_BYTES,
  readJsonFile,
} from "./adapters.js";
import { claudeSyncStatus, DEFAULT_AUTO_MEMORY_ROOT, runClaudeSync } from "./claude-sync.js";
import { codexSyncStatus, runCodexSync } from "./codex-sync.js";
import { migrate } from "./migrate.js";
import { analyzeMemory, memoryHealthToProposal } from "./analysis.js";
import { summarizeMemoryHealth } from "./health-summary.js";
import { addDagOverlay, analyzeDagOverlay, type DagOverlayInput } from "./dag.js";
import { dagAnalysisToKeyedProposals, deriveAdmit, memoryHealthDerivationKey } from "./derivation.js";
import { diffStore, parseKinds, parseSince, renderDiffSummary } from "./diff.js";
import { repairEdgeTargets } from "./edge-repair.js";
import { renderDeltasCsv, valueSeries } from "./deltas.js";
import { runAndRecordEval, runEvalAndDerive, type RecallEvalSuite } from "./evals.js";
import { addHyperedge, type HyperedgeInput } from "./hyperedges.js";
import { traceImpact } from "./impact.js";
import { importGlobalToLocal } from "./local-import.js";
import { consolidateProjects } from "./consolidate.js";
import { compileProjectFirst, importHomeIntoProject } from "./home-fallback.js";
import { cellExpansionView, inspectCell, resolveCell } from "./cell-context.js";
import { compileContext, formatContextPacket } from "./compile.js";
import { buildWriteGuidance } from "./guidance.js";
import { FederatedReadStore } from "./federated-store.js";
import { scopeStore } from "./scoped-store.js";
import { runOperatorCycle } from "./operator.js";
import { runProgramCell } from "./programs.js";
import { reindexSemantic } from "./semantic.js";
import { maintainAll, maintainStore } from "./maintain.js";
import { serializeGraph, parseNetlist, loadNetlist, type LoadMode } from "./netlist.js";
import {
  homeDbPath,
  recallHomeDir,
  listProjects,
  localGraphPaths,
  pruneProjects,
  readableGraphPaths,
  registerProject,
  registryDbPath,
  resolveDbForSlug,
  whereProject,
  ensureProjectForCwd,
  findProjectForCwd,
  gitWorktreeInfo,
  projectRouteDir,
  autoProjectExclusion,
} from "./routing.js";
import { exportFiles, gitPull, gitPush, hasRemote, hookInstalled, installPrePushHook, localMemoryTip, repoTopLevel } from "./git-sync.js";
import { validateProposal } from "./schema.js";
import {
  crontabEquivalent,
  installService,
  launchctlLoadCommand,
  launchctlUnloadCommand,
  serviceStatus,
  uninstallService,
  type ServiceOptions,
} from "./service.js";
import { SqliteStore } from "./store.js";
import type { AdmissionResult, Store, WriteProposal } from "./types.js";

export const CLI_NAME = "recall-memory-substrate";
export const CLI_VERSION = "0.12.1";

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export interface RunCliOptions extends CliIo {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: string;
}

interface ParsedArgs {
  command: string[];
  db?: string;
  from?: string;
  project?: string;
  jsonPath?: string;
  slug?: string;
  description?: string;
  root?: string;
  remote?: string;
  file?: string;
  mode?: string;
  out?: string;
  globalDb?: string;
  topics?: string[];
  limitExplicit?: number;
  derive: boolean;
  apply: boolean;
  reindex: boolean;
  missingOnly: boolean;
  noHyperedges: boolean;
  includeNested?: boolean;
  noHomeFallback?: boolean;
  words: number;
  limit: number;
  noHealth: boolean;
  inlineRefs: boolean;
  refParams: boolean;
  keepAutoMemory: boolean;
  writeGate: boolean;
  allGraphs: boolean;
  suggestPrograms: boolean;
  noSuggestPrograms: boolean;
  noGuidance: boolean;
  intervalMin?: number;
  since?: string;
  kinds?: string;
  summary: boolean;
  csv: boolean;
  topic: boolean;
  maxItems?: number;
  depth?: number;
}

interface Route {
  scope: "explicit" | "project" | "home";
  dbPath: string;
  reason: string;
  slug?: string;
}

export function runCli(argv: string[], options: RunCliOptions = {}): number {
  const out = options.stdout ?? ((text: string) => process.stdout.write(text));
  const err = options.stderr ?? ((text: string) => process.stderr.write(text));
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  try {
    const args = parseArgs(argv);
    const [command, subcommand] = args.command;
    if (!command || command === "help" || command === "--help" || command === "-h") {
      out(helpText());
      return 0;
    }
    if (command === "version" || command === "--version" || command === "-v") {
      out(`${JSON.stringify({ name: CLI_NAME, version: CLI_VERSION })}\n`);
      return 0;
    }

    if (command === "project" && (!subcommand || subcommand === "list")) {
      outJson(out, { projects: listProjects(registryDbPath(env)) });
      return 0;
    }
    if (command === "project" && subcommand === "consolidate") {
      outJson(out, consolidateProjects({
        registryDb: registryDbPath(env),
        archiveDir: join(recallHomeDir(env), "archive"),
        apply: args.apply,
        includeNested: args.includeNested,
        now: options.now,
      }));
      return 0;
    }
    if (command === "project" && subcommand === "import-home") {
      const slug = args.command[2] ?? args.project;
      if (!slug) throw new Error("project import-home requires a project slug");
      const dbPath = resolveDbForSlug(slug, registryDbPath(env));
      if (!dbPath) throw new Error(`unknown project: ${slug}`);
      const home = new SqliteStore(homeDbPath(env));
      try {
        const local = openWriteStore(dbPath);
        try {
          outJson(out, importHomeIntoProject(home, local, slug, { apply: args.apply, now: options.now }));
        } finally {
          local.close();
        }
      } finally {
        home.close();
      }
      return 0;
    }
    if (command === "project" && subcommand === "prune") {
      outJson(out, pruneProjects({ registryDb: registryDbPath(env), apply: args.apply }));
      return 0;
    }
    if ((command === "project" && subcommand === "where") || command === "where") {
      outJson(out, routeOutput(resolveRoute(args, cwd, env), env));
      return 0;
    }
    if (command === "git") {
      return runGitCommand(subcommand, args, cwd, env, out, options.now ?? new Date().toISOString());
    }
    if (command === "project" && subcommand === "ensure") {
      const ensured = ensureProjectForCwd(args.root ?? cwd, env, registryDbPath(env), undefined, options.now ?? new Date().toISOString());
      if (ensured.scope === "project") {
        ensureDbParent(ensured.dbPath);
        new SqliteStore(ensured.dbPath).close();
      }
      outJson(out, {
        scope: ensured.scope,
        dbPath: ensured.dbPath,
        reason: ensured.reason,
        ...(ensured.project ? { slug: ensured.project.slug, root: ensured.project.rootPath } : {}),
        autoRegistered: ensured.autoRegistered,
      });
      return 0;
    }
    if ((command === "project" && subcommand === "init") || command === "init") {
      const record = registerProject(
        {
          root: args.root ?? cwd,
          slug: args.slug,
          dbPath: args.db,
          description: args.description,
        },
        options.now ?? new Date().toISOString(),
        registryDbPath(env),
      );
      ensureDbParent(record.dbPath);
      const store = new SqliteStore(record.dbPath);
      try {
        outJson(out, { status: "initialized", project: record, stats: store.stats() });
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === "validate") {
      const proposal = readProposal(args);
      const result = validateProposal(proposal);
      outJson(out, result);
      return result.ok ? 0 : 1;
    }

    const route = resolveRoute(args, cwd, env);
    if (command === "status") {
      const store = openWriteStore(route.dbPath);
      try {
        outJson(out, { name: CLI_NAME, version: CLI_VERSION, route: routeOutput(route, env), stats: store.stats() });
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === "storage") {
      const store = openWriteStore(route.dbPath);
      try {
        if (!("storageStats" in store)) throw new Error("storage stats are unavailable on this store");
        outJson(out, store.storageStats());
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === "admit" || command === "write-propose") {
      const proposal = readProposal(args);
      const store = openWriteStore(route.dbPath);
      try {
        // Derive the actor's standing calibration factor from this store's
        // history (buildCell keys producedBy on owner, default "claude-code")
        // and feed it into R1. Neutral (1) until the actor has >= 3 outcomes.
        const calibrationFactor = actorCalibrationFactor(store, proposal.owner ?? "claude-code");
        const result = admit(proposal, {
          store,
          now: options.now,
          calibrationFactor,
          integrityGate: args.writeGate,
        });
        if (result.accepted && result.cell && !args.noGuidance) {
          const suggest = args.noSuggestPrograms
            ? false
            : args.suggestPrograms || env.RECALL_SUGGEST_PROGRAMS !== "0";
          outJson(out, {
            ...result,
            guidance: buildWriteGuidance(store, result.cell, result, { suggestPrograms: suggest }),
          });
        } else {
          outJson(out, result);
        }
        return result.accepted ? 0 : 1;
      } finally {
        store.close();
      }
    }

    // export/import archive: the archive format (v2) carries cells plus
    // hyperedges/semanticVectors/dagOverlays/programRuns/evalRuns/operatorRuns.
    // A partial archive (e.g. hand-edited to drop some cells) still imports
    // cleanly, but importing it rewrites each imported cell's edgesOut to the
    // archived snapshot: it is an overwrite of that cell's edges, not a merge
    // with whatever edges the target store already has for that key.
    if (command === "export") {
      const store = openWriteStore(route.dbPath);
      try {
        const archive = exportCellArchive(store, options.now ?? new Date().toISOString());
        if (args.out) {
          writeFileSync(args.out, JSON.stringify(archive, null, 2));
        } else {
          outJson(out, archive);
        }
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "import" && subcommand === "local") {
      const globalDbPathArg = args.globalDb ?? homeDbPath(env);
      const source = new SqliteStore(globalDbPathArg);
      try {
        const local = openWriteStore(route.dbPath);
        try {
          const summary = importGlobalToLocal(source, local, {
            project: route.slug ?? args.project,
            topics: args.topics,
            includeHyperedges: !args.noHyperedges,
            apply: args.apply,
            limit: args.limitExplicit,
            now: options.now,
          });
          outJson(out, summary);
          return importExitCode(summary);
        } finally {
          local.close();
        }
      } finally {
        source.close();
      }
    }

    if (command === "import") {
      const store = openWriteStore(route.dbPath);
      try {
        if (subcommand === "archive") {
          const summary = importCellArchive(store, readJsonValue(args, "archive import"), { apply: args.apply });
          if (args.apply && args.reindex) {
            const reindexed = reindexSemantic(store);
            outJson(out, { ...summary, reindexed });
          } else {
            outJson(out, summary);
          }
          return importExitCode(summary);
        }
        if (subcommand === "mem0") {
          const summary = importMem0(store, readJsonValue(args, "mem0 import"), {
            apply: args.apply,
            now: options.now,
            project: route.slug ?? args.project,
          });
          outJson(out, summary);
          return importExitCode(summary);
        }
        if (subcommand === "zep") {
          const summary = importZep(store, readJsonValue(args, "zep import"), {
            apply: args.apply,
            now: options.now,
            project: route.slug ?? args.project,
          });
          outJson(out, summary);
          return importExitCode(summary);
        }
        if (subcommand === "auto-memory") {
          const root = args.root ?? (env.HOME ? join(env.HOME, ".claude", "projects") : DEFAULT_AUTO_MEMORY_ROOT);
          const summary = importAutoMemory(store, root, {
            apply: args.apply,
            now: options.now,
            project: route.slug ?? args.project,
          });
          outJson(out, summary);
          return importExitCode(summary);
        }
        throw new Error("import requires one of: archive, mem0, zep, auto-memory");
      } finally {
        store.close();
      }
    }

    if (command === "compile") {
      const objective = queryFrom(args, 1, "compile requires a task");
      return withReadStore(args, route, env, (store) => {
        const compileOpts = {
          budgetWords: args.words,
          limit: args.limit,
          includeHealth: !args.noHealth,
          inlineReferenceValues: args.inlineRefs,
          includeReferenceParameters: args.refParams,
        };
        // Project first: home is read only when the project graph has nothing relevant.
        const homePath = homeDbPath(env);
        const useHome = route.scope === "project" && route.slug && !args.db && !args.noHomeFallback
          && env.RECALL_HOME_FALLBACK?.trim() !== "0" && resolve(homePath) !== resolve(route.dbPath) && existsSync(homePath);
        if (!useHome) {
          out(`${formatContextPacket(compileContext(store, objective, compileOpts))}\n`);
          return 0;
        }
        const home = new SqliteStore(homePath);
        try {
          out(`${formatContextPacket(compileProjectFirst(store, objective, { ...compileOpts, graph: route.slug }, { home, project: route.slug! }))}\n`);
        } finally {
          home.close();
        }
        return 0;
      });
    }

    if (command === "search") {
      const query = queryFrom(args, 1, "search requires a query");
      return withReadStore(args, route, env, (store) => {
        outJson(out, { query, hits: store.search(query, { limit: args.limit }) });
        return 0;
      });
    }

    if (command === "deltas") {
      const target = args.command[1];
      if (!target) throw new Error("deltas requires a cell key, handle, or --topic <topic>");
      return withReadStore(args, route, env, (store) => {
        const rows = valueSeries(store, target, { topic: args.topic });
        if (args.csv) {
          out(renderDeltasCsv(rows));
        } else {
          outJson(out, { target, mode: args.topic ? "topic" : "lineage", rows });
        }
        return 0;
      });
    }

    if (command === "diff") {
      if (!args.since) throw new Error("diff requires --since <ISO|30m|2h|7d|4w>");
      const since = parseSince(args.since, options.now ?? new Date().toISOString());
      const kinds = args.kinds === undefined ? undefined : parseKinds(args.kinds);
      return withReadStore(args, route, env, (store) => {
        // No scope.project filter here: routing already picked the store.
        // A project route opens that project's own DB file, whose cells keep
        // scope.project === "default" unless an import stamped it, so
        // re-filtering by the routing slug would report zero activity.
        const result = diffStore(store, {
          since,
          kinds,
          maxItems: args.maxItems,
        });
        if (args.summary) {
          out(`${renderDiffSummary(result, route.slug ?? "")}\n`);
        } else {
          outJson(out, result);
        }
        return 0;
      });
    }

    if (command === "cell" && (!subcommand || subcommand === "show")) {
      const target = args.command[subcommand === "show" ? 2 : 1];
      if (!target) throw new Error("cell show requires a key or handle");
      return withReadStore(args, qualifiedRoute([target], args, route, env), env, (store) => {
        // Deliberately does NOT bump salience: `cell show` is developer
        // inspection and must stay a pure read (it runs between archive
        // export and re-import, where a mutation would break round-trip
        // idempotence). Retrieval reinforcement is the agent-facing recall_cell
        // MCP tool's job, where a read genuinely is the agent's attention.
        const inspected = inspectCell(store, target);
        outJson(out, args.summary || inspected.requestedField
          ? cellExpansionView(inspected, { summary: args.summary }) : inspected);
        return 0;
      });
    }

    if (command === "impact") {
      const targets = args.command.slice(1);
      if (targets.length === 0) throw new Error("impact requires at least one key or handle");
      return withReadStore(args, qualifiedRoute(targets, args, route, env), env, (store) => {
        const reports = targets.map((target) => traceImpact(store, target, {
          maxDepth: args.depth,
          limit: args.limitExplicit,
        }));
        outJson(out, { reports });
        return 0;
      });
    }

    if (command === "hyperedge" && subcommand === "add") {
      const input = readJsonValue(args, "hyperedge add") as HyperedgeInput;
      const store = openWriteStore(route.dbPath);
      try {
        outJson(out, addHyperedge(store, input, options.now));
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "hyperedge" && subcommand === "show") {
      const id = args.command[2];
      if (!id) throw new Error("hyperedge show requires an id");
      return withReadStore(args, route, env, (store) => {
        const hyperedge = store.getHyperedge(id);
        if (!hyperedge) throw new Error(`Unknown hyperedge: ${id}`);
        outJson(out, hyperedge);
        return 0;
      });
    }

    if (command === "hyperedge" && subcommand === "list") {
      return withReadStore(args, route, env, (store) => {
        outJson(out, { hyperedges: store.listHyperedges(args.limit) });
        return 0;
      });
    }

    if (command === "dag" && subcommand === "add") {
      const input = readJsonValue(args, "dag add") as DagOverlayInput;
      const store = openWriteStore(route.dbPath);
      try {
        outJson(out, addDagOverlay(store, input, options.now));
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "dag" && subcommand === "show") {
      const id = args.command[2];
      if (!id) throw new Error("dag show requires an id");
      return withReadStore(args, route, env, (store) => {
        const overlay = store.getDagOverlay(id);
        if (!overlay) throw new Error(`Unknown dag overlay: ${id}`);
        outJson(out, overlay);
        return 0;
      });
    }

    if (command === "dag" && subcommand === "list") {
      return withReadStore(args, route, env, (store) => {
        outJson(out, { dagOverlays: store.listDagOverlays(args.limit) });
        return 0;
      });
    }

    if (command === "dag" && subcommand === "analyze") {
      const id = args.command[2];
      if (!id) throw new Error("dag analyze requires an id");
      if (!args.derive) {
        return withReadStore(args, route, env, (store) => {
          const overlay = store.getDagOverlay(id);
          if (!overlay) throw new Error(`Unknown dag overlay: ${id}`);
          outJson(out, analyzeDagOverlay(overlay));
          return 0;
        });
      }
      const store = openWriteStore(route.dbPath);
      try {
        const overlay = store.getDagOverlay(id);
        if (!overlay) throw new Error(`Unknown dag overlay: ${id}`);
        const analysis = analyzeDagOverlay(overlay);
        const now = options.now ?? new Date().toISOString();
        const results = dagAnalysisToKeyedProposals(analysis, { project: route.slug ?? args.project }).map((kp) =>
          deriveAdmit(store, kp.proposal, kp.key, now),
        );
        outJson(out, { analysis, derived: summarizeDerived(results) });
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "program" && subcommand === "run") {
      const target = args.command[2];
      if (!target) throw new Error("program run requires a key or handle");
      const store = openWriteStore(route.dbPath);
      try {
        const program = resolveCell(store, target);
        if (!program) throw new Error(`unknown program: ${target}`);
        const now = options.now ?? new Date().toISOString();
        const { run, derived } = runProgramCell(store, program, now, { derive: args.derive });
        outJson(out, {
          run,
          derived: derived ? { accepted: derived.accepted, duplicateOf: derived.duplicateOf } : undefined,
        });
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "program" && subcommand === "list") {
      return withReadStore(args, route, env, (store) => {
        const programs = store
          .active()
          .filter((cell) => cell.kind === "prg" && cell.props.program !== undefined)
          .map((cell) => {
            const spec = cell.props.program as { operation?: string; description?: string };
            return {
              key: cell.key,
              handle: cell.handle,
              operation: spec?.operation,
              description: spec?.description,
              runCount: typeof cell.props.runCount === "number" ? cell.props.runCount : 0,
            };
          });
        outJson(out, { programs });
        return 0;
      });
    }

    if (command === "program" && subcommand === "runs") {
      const target = args.command[2];
      const store = openWriteStore(route.dbPath);
      try {
        if (!("listProgramRuns" in store)) throw new Error("program run history is unavailable on this store");
        let programKey: string | undefined;
        if (target) {
          const program = resolveCell(store, target);
          if (!program) throw new Error(`unknown program: ${target}`);
          programKey = program.key;
        }
        const runs = store.listProgramRuns({ programKey, limit: args.limit });
        outJson(out, { runs });
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "program" && subcommand === "show-run") {
      const id = args.command[2];
      if (!id) throw new Error("program show-run requires an id");
      const store = openWriteStore(route.dbPath);
      try {
        if (!("getProgramRun" in store)) throw new Error("program run history is unavailable on this store");
        const run = store.getProgramRun(id);
        if (!run) throw new Error(`Unknown program run: ${id}`);
        outJson(out, run);
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "eval" && subcommand === "run") {
      const suite = args.jsonPath ? readEvalSuite(args) : undefined;
      const store = openWriteStore(route.dbPath);
      try {
        const now = options.now ? new Date(options.now) : new Date();
        if (args.derive) {
          const { result, derived } = runEvalAndDerive(store, suite, now, { project: route.slug ?? args.project });
          outJson(out, { ...result, derived: { accepted: derived.accepted, duplicateOf: derived.duplicateOf } });
        } else {
          const result = runAndRecordEval(store, suite, now);
          outJson(out, result);
        }
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "eval" && subcommand === "list") {
      const store = openWriteStore(route.dbPath);
      try {
        if (!("listEvalRuns" in store)) throw new Error("eval run history is unavailable on this store");
        outJson(out, { runs: store.listEvalRuns(args.limit) });
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "eval" && subcommand === "show") {
      const id = args.command[2];
      if (!id) throw new Error("eval show requires an id");
      const store = openWriteStore(route.dbPath);
      try {
        if (!("getEvalRun" in store)) throw new Error("eval run history is unavailable on this store");
        const run = store.getEvalRun(id);
        if (!run) throw new Error(`Unknown eval run: ${id}`);
        outJson(out, run);
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "health") {
      if (!args.derive) {
        return withReadStore(args, route, env, (store) => {
          const report = analyzeMemory(store, options.now ? new Date(options.now) : undefined);
          outJson(out, args.summary ? summarizeMemoryHealth(report) : report);
          return 0;
        });
      }
      const store = openWriteStore(route.dbPath);
      try {
        const now = options.now ? new Date(options.now) : new Date();
        const report = analyzeMemory(store, now);
        const project = route.slug ?? args.project;
        const proposal = memoryHealthToProposal(report, { project });
        const derived = deriveAdmit(store, proposal, memoryHealthDerivationKey(now, project), now.toISOString());
        outJson(out, { report: args.summary ? summarizeMemoryHealth(report) : report, derive: derived });
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "operate" && (!subcommand || subcommand === "once")) {
      const store = openWriteStore(route.dbPath);
      try {
        outJson(out, runOperatorCycle(store, options.now ?? new Date().toISOString(), { derive: args.derive }));
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "operate" && subcommand === "list") {
      const store = openWriteStore(route.dbPath);
      try {
        if (!("listOperatorRuns" in store)) throw new Error("operator run history is unavailable on this store");
        outJson(out, { runs: store.listOperatorRuns(args.limit) });
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "operate" && subcommand === "show") {
      const id = args.command[2];
      if (!id) throw new Error("operate show requires an id");
      const store = openWriteStore(route.dbPath);
      try {
        if (!("getOperatorRun" in store)) throw new Error("operator run history is unavailable on this store");
        const run = store.getOperatorRun(id);
        if (!run) throw new Error(`Unknown operator run: ${id}`);
        outJson(out, run);
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "render") {
      const store = openWriteStore(route.dbPath);
      try {
        out(`${serializeGraph(store.active())}\n`);
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "load") {
      if (!args.file) throw new Error("load requires --file <netlist.mal>");
      const mode = (args.mode ?? "replay") as LoadMode;
      if (!["replay", "verify", "merge"].includes(mode)) throw new Error("--mode must be replay, verify, or merge");
      const store = openWriteStore(route.dbPath);
      try {
        const { nodes, errors } = parseNetlist(readFileSync(args.file, "utf8"));
        outJson(out, { parseErrors: errors, ...loadNetlist(nodes, store, mode) });
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "migrate") {
      if (!args.from) throw new Error("migrate requires --from <old.sqlite3>");
      const dbPath = args.db ?? homeDbPath(env);
      const store = openWriteStore(dbPath);
      try {
        const result = migrate(args.from, store, { apply: args.apply, registryDb: registryDbPath(env) });
        outJson(out, result);
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "claude" && subcommand === "status") {
      outJson(out, claudeSyncStatus({ home: env.HOME }));
      return 0;
    }

    if (command === "claude" && (!subcommand || subcommand === "sync")) {
      const keepAutoMemory = args.keepAutoMemory;
      outJson(
        out,
        runClaudeSync({
          home: env.HOME,
          apply: args.apply,
          disableAutoMemory: keepAutoMemory ? false : undefined,
          importMemory: keepAutoMemory ? false : undefined,
          autoMemoryRoot: args.root,
          dbPath: args.db,
          now: options.now,
          writeGate: args.writeGate,
        }),
      );
      return 0;
    }

    if (command === "codex" && subcommand === "status") {
      outJson(out, codexSyncStatus({ home: env.HOME, codexHome: env.CODEX_HOME }));
      return 0;
    }

    if (command === "codex" && (!subcommand || subcommand === "sync")) {
      outJson(
        out,
        runCodexSync({
          home: env.HOME,
          codexHome: env.CODEX_HOME,
          apply: args.apply,
          recallDb: args.db,
          writeGate: args.writeGate,
        }),
      );
      return 0;
    }

    if (command === "reindex") {
      const store = openWriteStore(route.dbPath);
      try {
        const indexed = reindexSemantic(store, { onlyMissing: args.missingOnly });
        outJson(out, { indexed });
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "repair-edges") {
      const store = openWriteStore(route.dbPath);
      try {
        outJson(out, repairEdgeTargets(store, { apply: args.apply }));
        return 0;
      } finally { store.close(); }
    }

    // maintain always derives: there is no --no-derive flag, since deriving
    // (operator + eval + health witnesses) is the whole purpose of a
    // maintenance pass, not an optional extra.
    // Note: --db <path> without --project leaves route.slug undefined, so the
    // single-store branch below runs as graph "home" and binds the health
    // witness's project bucket to null, not to whatever project actually
    // owns that db file.
    if (command === "maintain") {
      const now = options.now ? new Date(options.now) : new Date();
      if (args.allGraphs) {
        outJson(out, maintainAll(env, now));
        return 0;
      }
      const store = openWriteStore(route.dbPath);
      try {
        const graph = route.slug ?? "home";
        outJson(out, [maintainStore(store, graph, now)]);
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "service" && subcommand === "install") {
      const opts = serviceOptionsFromEnv(env, args);
      const result = installService(opts);
      outJson(out, result);
      err(`${serviceLoadNote(opts)}\n`);
      return 0;
    }

    if (command === "service" && subcommand === "uninstall") {
      const opts = serviceOptionsFromEnv(env, args);
      const result = uninstallService(opts);
      outJson(out, result);
      err(`${serviceUnloadNote(opts)}\n`);
      return 0;
    }

    if (command === "service" && (!subcommand || subcommand === "status")) {
      const opts = serviceOptionsFromEnv(env, args);
      outJson(out, serviceStatus(opts));
      return 0;
    }

    throw new Error(`Unknown command: ${args.command.join(" ")}`);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseArgs(argv: string[]): ParsedArgs {
  const command: string[] = [];
  const parsed: ParsedArgs = {
    command,
    derive: false,
    apply: false,
    reindex: false,
    missingOnly: false,
    noHyperedges: false,
    words: 900,
    limit: 10,
    noHealth: false,
    inlineRefs: false,
    refParams: false,
    keepAutoMemory: false,
    writeGate: false,
    allGraphs: false,
    suggestPrograms: false,
    noSuggestPrograms: false,
    noGuidance: false,
    summary: false,
    csv: false,
    topic: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--db") parsed.db = requireValue(argv, ++i, arg);
    else if (arg === "--from") parsed.from = requireValue(argv, ++i, arg);
    else if (arg === "--project") parsed.project = requireValue(argv, ++i, arg);
    else if (arg === "--json") parsed.jsonPath = requireValue(argv, ++i, arg);
    else if (arg === "--slug") parsed.slug = requireValue(argv, ++i, arg);
    else if (arg === "--description") parsed.description = requireValue(argv, ++i, arg);
    else if (arg === "--root") parsed.root = requireValue(argv, ++i, arg);
    else if (arg === "--remote") parsed.remote = requireValue(argv, ++i, arg);
    else if (arg === "--file") parsed.file = requireValue(argv, ++i, arg);
    else if (arg === "--mode") parsed.mode = requireValue(argv, ++i, arg);
    else if (arg === "--out") parsed.out = requireValue(argv, ++i, arg);
    else if (arg === "--global-db") parsed.globalDb = requireValue(argv, ++i, arg);
    else if (arg === "--topics") parsed.topics = splitTopics(requireValue(argv, ++i, arg));
    else if (arg === "--derive") parsed.derive = true;
    else if (arg === "--apply") parsed.apply = true;
    else if (arg === "--reindex") parsed.reindex = true;
    else if (arg === "--missing-only") parsed.missingOnly = true;
    else if (arg === "--no-hyperedges") parsed.noHyperedges = true;
    else if (arg === "--include-nested") parsed.includeNested = true;
    else if (arg === "--no-home-fallback") parsed.noHomeFallback = true;
    else if (arg === "--no-health") parsed.noHealth = true;
    else if (arg === "--inline-refs") parsed.inlineRefs = true;
    else if (arg === "--ref-params") parsed.refParams = true;
    else if (arg === "--keep-automemory") parsed.keepAutoMemory = true;
    else if (arg === "--write-gate") parsed.writeGate = true;
    else if (arg === "--all-graphs") parsed.allGraphs = true;
    else if (arg === "--suggest-programs") parsed.suggestPrograms = true;
    else if (arg === "--no-suggest-programs") parsed.noSuggestPrograms = true;
    else if (arg === "--no-guidance") parsed.noGuidance = true;
    else if (arg === "--interval-min") parsed.intervalMin = positiveInt(requireValue(argv, ++i, arg), arg);
    else if (arg === "--since") parsed.since = requireValue(argv, ++i, arg);
    else if (arg === "--kinds") parsed.kinds = requireValue(argv, ++i, arg);
    else if (arg === "--summary") parsed.summary = true;
    else if (arg === "--csv") parsed.csv = true;
    else if (arg === "--topic") parsed.topic = true;
    else if (arg === "--max-items") parsed.maxItems = positiveInt(requireValue(argv, ++i, arg), arg);
    else if (arg === "--depth") parsed.depth = positiveInt(requireValue(argv, ++i, arg), arg);
    else if (arg === "--words") parsed.words = positiveInt(requireValue(argv, ++i, arg), arg);
    else if (arg === "--limit") {
      parsed.limit = positiveInt(requireValue(argv, i + 1, arg), arg);
      parsed.limitExplicit = parsed.limit;
      i += 1;
    } else command.push(arg);
  }
  return parsed;
}

function splitTopics(value: string): string[] {
  return value
    .split(",")
    .map((topic) => topic.trim())
    .filter((topic) => topic !== "");
}

function resolveRoute(args: ParsedArgs, cwd: string, env: NodeJS.ProcessEnv): Route {
  if (args.db) return { scope: "explicit", dbPath: args.db, reason: "--db override" };
  if (args.project) {
    const dbPath = resolveDbForSlug(args.project, registryDbPath(env));
    if (!dbPath) throw new Error(`unknown project: ${args.project}`);
    return { scope: "project", dbPath, reason: `--project ${args.project}`, slug: args.project };
  }
  const route = whereProject(cwd, env, registryDbPath(env));
  return {
    scope: route.scope,
    dbPath: route.dbPath,
    reason: route.reason,
    slug: route.project?.slug,
  };
}

// A project compile can borrow home lines whose ids are qualified as
// home:<key>. Expanding one from the project folder must read the graph the
// id names, not fail against the project graph, so a read whose every target
// names one other local graph is routed there. Explicit --db/--project win.
function qualifiedRoute(targets: string[], args: ParsedArgs, route: Route, env: NodeJS.ProcessEnv): Route {
  if (args.db || args.project || route.scope !== "project") return route;
  const graphs = localGraphPaths(env, registryDbPath(env));
  const current = graphs.find(entry => resolve(entry.path) === resolve(route.dbPath))?.graph;
  const named = new Set(targets.map((target) => {
    const parts = target.split(":");
    // kind:graph:key (as packet rows print it) or graph:key
    const candidates = parts.length >= 3 ? [parts[0], parts[1]] : parts.length === 2 ? [parts[0]] : [];
    return candidates.find(token => graphs.some(entry => entry.graph === token));
  }));
  if (named.size !== 1) return route;
  const graph = [...named][0];
  if (!graph || graph === current) return route;
  const target = graphs.find(entry => entry.graph === graph)!;
  return { scope: "explicit", dbPath: target.path, reason: `qualified id names graph ${graph}`, slug: graph === "home" ? undefined : graph };
}

function withReadStore<T>(
  args: ParsedArgs,
  route: Route,
  env: NodeJS.ProcessEnv,
  run: (store: Store) => T,
): T {
  if (!args.db && !args.project && route.scope === "home") {
    const store = new FederatedReadStore(localGraphPaths(env, registryDbPath(env)));
    try {
      return run(store);
    } finally {
      store.close();
    }
  }
  const store = openWriteStore(route.dbPath);
  try {
    const graph = localGraphPaths(env, registryDbPath(env)).find(entry => resolve(entry.path) === resolve(route.dbPath));
    return run(graph ? scopeStore(store, graph.graph) : store);
  } finally {
    store.close();
  }
}

function openWriteStore(dbPath: string): SqliteStore {
  ensureDbParent(dbPath);
  return new SqliteStore(dbPath);
}

function summarizeDerived(results: AdmissionResult[]): {
  accepted: number;
  duplicates: number;
  rejected: number;
} {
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

// Team memory through git. The repository's top level is this graph's
// project root; its shareable cells live under refs/recall/memory.
function runGitCommand(
  sub: string | undefined,
  args: ParsedArgs,
  cwd: string,
  env: NodeJS.ProcessEnv,
  out: (text: string) => void,
  now: string,
): number {
  const start = args.root ?? cwd;
  const remote = args.remote ?? "origin";
  const top = repoTopLevel(start);
  if (sub === "auto") {
    // Session start: any folder gets its project graph; a repository whose
    // remote already carries team memory joins it (hook + merge). A repo no
    // one has opted in stays local, so nothing is published by default.
    if (!top) {
      const ensured = ensureProjectForCwd(start, env, registryDbPath(env), undefined, now);
      outJson(out, { repo: false, scope: ensured.scope, slug: ensured.project?.slug, autoRegistered: ensured.autoRegistered });
      return 0;
    }
  }
  if (!top) throw new Error(`not inside a git repository: ${start}`);
  const { record, repoRoot } = gitProjectFor(start, top, env, now);
  ensureDbParent(record.dbPath);
  const store = new SqliteStore(record.dbPath);
  try {
    const opts = { repo: top, remote, project: record.slug, now };
    const base = {
      root: record.rootPath, slug: record.slug, dbPath: record.dbPath, remote,
      ...(record.rootPath !== repoRoot
        ? { note: `graph root ${record.rootPath} is a registered folder above repository ${repoRoot}; team sync is off for this repository` }
        : {}),
    };
    // A graph rooted above the repository holds memory from outside it, so it
    // is never published to the repository's remote or merged with it.
    if (record.rootPath !== repoRoot) {
      if (sub === "auto") {
        outJson(out, { ...base, repo: true, joined: false, reason: "graph root is above the repository; team sync is off" });
        return 0;
      }
      if (sub === "init" || sub === "push" || sub === "pull") {
        throw new Error(`refusing git ${sub}: graph ${record.slug} is rooted at ${record.rootPath}, above the repository ${repoRoot}; team sync only runs for a graph rooted at the repository's main working tree`);
      }
    }
    if (sub === "init") {
      const hook = installPrePushHook(top);
      const pull = hasRemote(top, remote) ? gitPull(store, opts) : null;
      outJson(out, { ...base, hook: hook.status, hookPath: hook.path, ...(hook.chained ? { chainedHook: hook.chained } : {}), pull });
      return 0;
    }
    if (sub === "pull") {
      outJson(out, { ...base, ...gitPull(store, opts) });
      return 0;
    }
    if (sub === "push") {
      outJson(out, { ...base, ...gitPush(store, opts) });
      return 0;
    }
    if (sub === "auto") {
      if (!hasRemote(top, remote)) {
        outJson(out, { ...base, repo: true, joined: false, reason: `no remote ${remote}` });
        return 0;
      }
      const pull = gitPull(store, opts);
      const enabled = pull.remoteHasMemory || localMemoryTip(top) !== null || hookInstalled(top);
      const hook = enabled ? installPrePushHook(top).status : null;
      outJson(out, { ...base, repo: true, joined: enabled, hook, pull });
      return 0;
    }
    if (sub === "status") {
      const { shared, withheld } = exportFiles(store);
      outJson(out, {
        ...base,
        hookInstalled: hookInstalled(top),
        localTip: localMemoryTip(top),
        shareable: shared,
        withheld,
      });
      return 0;
    }
    throw new Error(`unknown git subcommand: ${sub ?? "(none)"}; expected init, pull, push, auto or status`);
  } finally {
    store.close();
  }
}

// Every session on a repository shares one graph. A registered folder that
// covers the repository (its main tree, or any folder above it) is that graph;
// a linked worktree is looked up at its main tree, so worktree sessions never
// get graphs of their own. Only when nothing covers it is the main working
// tree registered.
function gitProjectFor(start: string, top: string, env: NodeJS.ProcessEnv, now: string) {
  const registry = registryDbPath(env);
  const repoRoot = gitWorktreeInfo(top)?.mainRoot ?? realpathSync.native(top);
  const existing = findProjectForCwd(projectRouteDir(start), listProjects(registry));
  if (existing) return { record: existing, repoRoot };
  const excluded = autoProjectExclusion(repoRoot, env);
  if (excluded && excluded !== "auto projects disabled") {
    throw new Error(`refusing to make ${repoRoot} a project graph: ${excluded}`);
  }
  return { record: registerProject({ root: repoRoot }, now, registry), repoRoot };
}

function ensureDbParent(dbPath: string): void {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
}

function routeOutput(route: Route, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const out: Record<string, unknown> = {
    scope: route.scope,
    dbPath: route.dbPath,
    reason: route.reason,
  };
  if (route.slug) out.slug = route.slug;
  if (route.scope === "home") {
    // Count what a union read actually opens. A registration without a
    // database contributes nothing, so reporting it as a member overstates
    // the union and hides registry debris.
    const locals = readableGraphPaths(env, registryDbPath(env));
    out.unionMembers = locals.length;
    out.locals = locals.map((member) => member.graph);
    const dead = pruneProjects({ registryDb: registryDbPath(env) }).pruned.length;
    if (dead > 0) {
      out.deadRegistrations = dead;
      out.hint = "recall project prune lists registrations with no root and no database; add --apply to remove them";
    }
  }
  return out;
}

// RECALL_LAUNCH_AGENTS_DIR/RECALL_LOG_DIR are env overrides for tests and for
// anyone who wants the service files somewhere other than the defaults;
// same convention as RECALL_HOME/RECALL_DB in routing.ts. --interval-min is
// the only CLI flag service install accepts.
function serviceOptionsFromEnv(env: NodeJS.ProcessEnv, args: ParsedArgs): ServiceOptions {
  const opts: ServiceOptions = {};
  if (args.intervalMin !== undefined) opts.intervalMinutes = args.intervalMin;
  const launchAgentsDir = env.RECALL_LAUNCH_AGENTS_DIR?.trim();
  if (launchAgentsDir) opts.launchAgentsDir = launchAgentsDir;
  const logDir = env.RECALL_LOG_DIR?.trim();
  if (logDir) opts.logDir = logDir;
  return opts;
}

// On macOS, print the launchctl command the user must run themselves (this
// module never invokes launchctl). On other platforms, launchd does not
// exist, so print a crontab-equivalent line instead: the plist file is still
// written (harmless, and portable if copied to a mac later).
function serviceLoadNote(opts: ServiceOptions): string {
  if (platform() === "darwin") {
    return `Run to activate: ${launchctlLoadCommand(opts)}`;
  }
  return `Non-macOS platform: no launchd. Crontab equivalent:\n${crontabEquivalent(opts)}`;
}

function serviceUnloadNote(opts: ServiceOptions): string {
  if (platform() === "darwin") {
    return `Run to deactivate: ${launchctlUnloadCommand(opts)}`;
  }
  return `Non-macOS platform: no launchd. Remove the equivalent crontab line if one was added.`;
}

function readProposal(args: ParsedArgs): WriteProposal {
  if (!args.jsonPath) throw new Error("--json <proposal.json> is required");
  const text = args.jsonPath === "-" ? readFileSync(0, "utf8") : readFileSync(args.jsonPath, "utf8");
  return JSON.parse(text) as WriteProposal;
}

function readJsonValue(args: ParsedArgs, label: string): unknown {
  if (!args.jsonPath) throw new Error("--json <file> is required");
  if (args.jsonPath === "-") {
    const text = readFileSync(0, "utf8");
    const size = Buffer.byteLength(text, "utf8");
    if (size > MAX_IMPORT_BYTES) {
      throw new Error(`${label}: file too large (${size} bytes > ${MAX_IMPORT_BYTES})`);
    }
    return JSON.parse(text) as unknown;
  }
  return readJsonFile(args.jsonPath, label);
}

// Minimal shape validation for a custom eval suite JSON payload: enough to
// give a clear error before it reaches runRecallEval, not full schema
// validation (case-kind validity is left to runRecallEval's own switch).
function readEvalSuite(args: ParsedArgs): RecallEvalSuite {
  const value = readJsonValue(args, "eval suite");
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("eval suite: expected an object with name and cases");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || !record.name) {
    throw new Error("eval suite: name must be a non-empty string");
  }
  if (!Array.isArray(record.cases)) {
    throw new Error("eval suite: cases must be an array");
  }
  return { name: record.name, cases: record.cases as RecallEvalSuite["cases"] };
}

function outJson(out: (text: string) => void, value: unknown): void {
  out(`${JSON.stringify(value, null, 2)}\n`);
}

// Import verbs (archive|mem0|zep|auto-memory|local) exit 1 when at least one
// item was rejected by admission and nothing landed: a fully-rejected import
// should not look like a clean no-op. An all-unchanged re-run (idempotent
// replay) has no rejected items, so it stays exit 0. Archive summaries never
// carry a "rejected" reason (they upsert cells directly, bypassing admit),
// so this is a no-op for import archive today; it is still applied uniformly
// in case that changes.
function importExitCode(summary: {
  created?: number;
  superseded?: number;
  items: { reason?: string }[];
}): number {
  const landed = (summary.created ?? 0) + (summary.superseded ?? 0);
  const hasRejection = summary.items.some((item) => item.reason?.startsWith("rejected"));
  return hasRejection && landed === 0 ? 1 : 0;
}

function queryFrom(args: ParsedArgs, start: number, error: string): string {
  const query = args.command.slice(start).join(" ").trim();
  if (!query) throw new Error(error);
  return query;
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

function positiveInt(value: string, flag: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${flag} must be a positive integer`);
  return parsed;
}

function helpText(): string {
  return `Recall CLI

Commands:
  recall project init [--slug name] [--description text] [--root path] [--db path]
  recall project list
  recall project prune [--apply]                  drop registrations with no root and no database (dry run by default; never deletes a database)
  recall project where
  recall project ensure [--root path]             register the folder (or its git top level) unless covered or excluded
  recall git init|pull|push|status|auto [--remote origin] [--root path]  team memory under refs/recall/memory
  recall where
  recall status [--db path] [--project slug]
  recall storage [--db path] [--project slug]
  recall compile "task" [--words 900] [--limit 10] [--no-health] [--inline-refs] [--ref-params] [--db path] [--project slug]
  recall search "query" [--limit 10] [--db path] [--project slug]
  recall cell show <key-or-handle[#field.path]> [--summary] [--db path] [--project slug]
  recall impact <key-or-handle>... [--depth 4] [--limit 50] [--db path] [--project slug]
  recall diff --since <ISO|30m|2h|7d|4w> [--kinds a,b] [--summary] [--max-items 12] [--db path] [--project slug]
  recall deltas <cell|topic> [--topic] [--csv]     numeric value series with deltas (lineage or topic)
  recall hyperedge add --json edge.json [--db path] [--project slug]
  recall hyperedge show <id> [--db path] [--project slug]
  recall hyperedge list [--limit 10] [--db path] [--project slug]
  recall dag add --json overlay.json [--db path] [--project slug]
  recall dag show <id> [--db path] [--project slug]
  recall dag list [--limit 10] [--db path] [--project slug]
  recall dag analyze <id> [--derive] [--db path] [--project slug]
  recall program run <key-or-handle> [--derive] [--db path] [--project slug]
  recall program list [--db path] [--project slug]
  recall program runs [<key-or-handle>] [--limit 10] [--db path] [--project slug]
  recall program show-run <id> [--db path] [--project slug]
  recall eval run [--derive] [--json suite.json|-] [--db path] [--project slug]
  recall eval list [--limit 10] [--db path] [--project slug]
  recall eval show <id> [--db path] [--project slug]
  recall health [--summary] [--derive] [--db path] [--project slug]
  recall operate once [--derive] [--db path] [--project slug]
  recall operate list [--limit 10] [--db path] [--project slug]
  recall operate show <id> [--db path] [--project slug]
  recall render [--db path] [--project slug]
  recall load --file netlist.mal [--mode replay|verify|merge] [--db path] [--project slug]
  recall export [--out file.json] [--db path] [--project slug]
  recall import archive --json archive.json [--apply] [--reindex] [--db path] [--project slug]
  recall import mem0 --json mem0.json [--apply] [--db path] [--project slug]
  recall import zep --json zep.json [--apply] [--db path] [--project slug]
  recall import auto-memory [--root path] [--apply] [--db path] [--project slug]
  recall import local [--global-db path] [--project slug] [--topics a,b] [--limit N] [--no-hyperedges] [--apply] [--db path]
  recall claude sync [--apply] [--keep-automemory] [--write-gate] [--root path] [--db path]  # five lifecycle events
  recall claude status
  recall codex sync [--apply] [--write-gate] [--db path]  # skill + /recall + MCP + AGENTS.md + native hooks; respects CODEX_HOME
  recall codex status
  recall reindex [--missing-only] [--db path] [--project slug]
  recall maintain [--all-graphs] [--db path] [--project slug]
  recall repair-edges [--apply] [--db path] [--project slug]
  recall service install [--interval-min 60]
  recall service uninstall
  recall service status
  recall migrate --from old.sqlite3 [--apply] [--db path]
  recall validate --json proposal.json
  recall admit --json proposal.json [--no-suggest-programs] [--no-guidance] [--db path] [--project slug]
      --no-suggest-programs  omit standing-program suggestions (on by default; RECALL_SUGGEST_PROGRAMS=0 also disables)
      --no-guidance       omit the guidance block
  recall version
`;
}

function isMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const modulePath = fileURLToPath(metaUrl);
  try {
    return modulePath === realpathSync(entry);
  } catch {
    return modulePath === entry;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}
