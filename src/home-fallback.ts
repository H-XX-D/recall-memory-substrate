// home-fallback.ts: project first, home only when the project has nothing.
//
// Project graphs exist so a session's context is that project's memory and
// not a keyword sweep over every project in the home graph. A compile routed
// to a project graph therefore answers from it alone whenever it selects any
// relevant cell. Only when it selects none (per-graph runtime snapshots such
// as memory-health and eval-run cells do not count) does it borrow, in order:
//   1. home cells whose scope.project names this project (matched by slug, so
//      MyGame, mygame and "My Game" all match), filtered before
//      any retrieval limit;
//   2. the whole home graph, as a last resort.
// Borrowed lines carry [graph:home] and graph-qualified ids (home:<key>), and
// compiler_state names the step that answered. The home graph is only read.
import { compileContext, selectedKeysOf, type ContextCompileOptions, type ContextPacket } from "./compile.js";
import { isGraphSnapshot } from "./consolidate.js";
import { decodeFederatedKey, FederatedReadStore } from "./federated-store.js";
import { importGlobalToLocal } from "./local-import.js";
import { slugify } from "./routing.js";
import { SqliteStore } from "./store.js";
import type { Cell, Store } from "./types.js";

export interface HomeFallback {
  /** The home graph store (read only here). */
  home: Store;
  /** The project's slug; home cells tagged with it are tried first. */
  project: string;
  /** Fewest relevant project cells that count as the project answering. Default 1. */
  minHits?: number;
}

export interface ProjectFirstOptions extends ContextCompileOptions {
  /** The routed graph's name, used to label its lines when home lines are added. */
  graph?: string;
}

/** Upper bound on project-tagged home cells copied into the scratch index. */
const TAGGED_CAP = 5000;

/** True when a cell's scope.project tag names the project slug. */
export function projectTagMatches(tag: string, slug: string): boolean {
  const target = slugify(tag);
  if (target === "project") return false;
  const base = slug.replace(/-[0-9a-f]{6}$/, "");
  return target === slug || target === base;
}

export function compileProjectFirst(
  store: Store,
  objective: string,
  opts: ProjectFirstOptions,
  fallback: HomeFallback | null,
  now: Date = new Date(),
): ContextPacket {
  const primary = compileContext(store, objective, opts, now);
  if (!fallback) return primary;
  const graph = opts.graph ?? fallback.project;
  const minHits = Math.max(1, fallback.minHits ?? 1);
  const answered = relevantCount(primary);
  if (answered >= minHits) {
    primary.compilerState.push(`graph_source=${graph}; home_fallback=not_needed; project_cells=${answered}`);
    return primary;
  }

  const budget = Math.max(80, (opts.budgetWords ?? 900) - primary.wordCount);
  const secondaryOpts: ContextCompileOptions = { ...opts, scope: undefined, budgetWords: budget };

  const tagged = taggedHomeCells(fallback.home, fallback.project);
  if (tagged.cells.length > 0) {
    const scratch = new SqliteStore(":memory:");
    try {
      for (const cell of tagged.cells) scratch.put(cell);
      const view = new FederatedReadStore([{ graph: "home", store: scratch }]);
      const secondary = compileContext(view, objective, secondaryOpts, now);
      if (relevantCount(secondary) > 0) {
        return mergePackets(primary, secondary, graph, [
          `graph_source=home; home_fallback=project_tagged; project_cells=${answered}; tags=${tagged.tags.join(",")}; home_tagged_cells=${tagged.cells.length}`,
        ]);
      }
    } finally {
      scratch.close();
    }
  }

  const whole = compileContext(new FederatedReadStore([{ graph: "home", store: fallback.home }]), objective, secondaryOpts, now);
  if (relevantCount(whole) > 0) {
    return mergePackets(primary, whole, graph, [
      `graph_source=home; home_fallback=whole_home; project_cells=${answered}; no home cell tagged ${fallback.project} matched, so these come from every project in home`,
    ]);
  }
  primary.compilerState.push(`graph_source=${graph}; home_fallback=none_found; project_cells=${answered}`);
  return primary;
}

function relevantCount(packet: ContextPacket): number {
  return selectedKeysOf(packet).filter((key) => !isGraphSnapshot({ key: decodeFederatedKey(key).key })).length;
}

function taggedHomeCells(home: Store, slug: string): { cells: Cell[]; tags: string[] } {
  if ("distinctProjects" in home && "activeWhere" in home) {
    const sqlite = home as unknown as SqliteStore;
    const tags = sqlite.distinctProjects().filter((tag) => projectTagMatches(tag, slug)).sort();
    const cells = tags.flatMap((project) => sqlite.activeWhere({ project, limit: TAGGED_CAP }));
    return { cells: cells.slice(0, TAGGED_CAP), tags };
  }
  const cells = home.active().filter((cell) => projectTagMatches(cell.scope.project, slug)).slice(0, TAGGED_CAP);
  return { cells, tags: [...new Set(cells.map((cell) => cell.scope.project))].sort() };
}

type LineSection =
  | "relevantMemory" | "activeBeliefs" | "conflicts" | "dependencies" | "risks" | "tasks" | "cellState"
  | "standingPrograms" | "translatedReferences" | "referenceParameters" | "staleOrLowTrust"
  | "suggestedNextActions" | "expansionIndex";

const LINE_SECTIONS: LineSection[] = [
  "relevantMemory", "activeBeliefs", "conflicts", "dependencies", "risks", "tasks", "cellState",
  "standingPrograms", "translatedReferences", "referenceParameters", "staleOrLowTrust",
  "suggestedNextActions", "expansionIndex",
];

function mergePackets(primary: ContextPacket, secondary: ContextPacket, graph: string, state: string[]): ContextPacket {
  const merged: ContextPacket = {
    ...primary,
    compilerState: [
      ...primary.compilerState,
      ...state,
      `home_lines=labelled [graph:home]; expand home:<key> ids with recall cell show home:<key> (CLI) or graph "home" (MCP)`,
      ...secondary.compilerState.map((line) => `home: ${line}`),
    ],
    expansionHandles: [...primary.expansionHandles, ...secondary.expansionHandles],
    wordCount: primary.wordCount + secondary.wordCount,
  };
  for (const section of LINE_SECTIONS) {
    merged[section] = [
      ...primary[section].map((line) => `[graph:${graph}] ${line}`),
      ...secondary[section].map((line) => `[graph:home] ${line}`),
    ];
  }
  return merged;
}

export interface HomeImportSummary {
  dryRun: boolean;
  project: string;
  /** The scope.project values in home that matched the project slug. */
  tags: string[];
  created: number;
  superseded: number;
  skipped: number;
  hyperedgesReattached: number;
  selectionTruncated: boolean;
}

/**
 * Copy home cells tagged with a project into that project's graph, through
 * the same admission path as `recall import local`. Dry run unless apply.
 * Re-running is idempotent: already-imported cells are skipped.
 */
export function importHomeIntoProject(
  home: Store,
  local: Store,
  slug: string,
  opts: { apply?: boolean; now?: string } = {},
): HomeImportSummary {
  const { tags } = taggedHomeCells(home, slug);
  const summary: HomeImportSummary = {
    dryRun: opts.apply !== true, project: slug, tags,
    created: 0, superseded: 0, skipped: 0, hyperedgesReattached: 0, selectionTruncated: false,
  };
  for (const tag of tags) {
    const part = importGlobalToLocal(home, local, { project: tag, apply: opts.apply, now: opts.now, limit: TAGGED_CAP });
    summary.created += part.created;
    summary.superseded += part.superseded;
    summary.skipped += part.skipped;
    summary.hyperedgesReattached += part.hyperedgesReattached;
    summary.selectionTruncated ||= part.selectionTruncated;
  }
  return summary;
}
