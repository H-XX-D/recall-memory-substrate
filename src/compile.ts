// compile: the read side. It asks the store for lexical hits (FTS5/BM25 when
// available, LIKE fallback otherwise) and renders the mini-index seeds. A
// zero-vocabulary or no-match query yields zero hits: a loud miss, not garbage.
import type { Cell, Kind, SearchHit, Store } from "./types.js";
import { renderMiniIndexLine } from "./render.js";
import { quoteString } from "./address.js";
import {
  degreeMap,
  fuseCandidates,
  contextMinimumShouldMatch,
  contextAnchorTerms,
  contextSearchTerms,
  matchesQuerySubject,
  TASK_CONTEXT_KIND_FACTOR,
  type RankedHit,
} from "./retrieval.js";
import { analyzeContext, challengeReviewActions } from "./analysis.js";
import { programSpecFromCell, selectProgramMembers, type ProgramSpec } from "./programs.js";
import {
  cellReferenceView,
  parseCellReference,
  previewReferenceValue,
  resolveCellReference,
} from "./references.js";

export interface CompileResult {
  hits: SearchHit[];
  lines: string[]; // rendered mini-index, one line per hit
}

export interface ContextCompileOptions {
  scope?: string; // optional caller-supplied routing identity, counted in the budget
  limit?: number;
  budgetWords?: number;
  includeConflicts?: boolean;
  includeNextActions?: boolean;
  includeHealth?: boolean; // default true
  inlineReferenceValues?: boolean; // default false
  includeReferenceParameters?: boolean; // default false
  graphDepth?: number; // default 2; authored-edge traversal after lexical seeding
}

export interface ContextPacket {
  objective: string;
  compilerState: string[];
  relevantMemory: string[];
  activeBeliefs: string[];
  conflicts: string[];
  dependencies: string[];
  risks: string[];
  tasks: string[];
  cellState: string[];
  standingPrograms: string[];
  translatedReferences: string[];
  referenceParameters: string[];
  staleOrLowTrust: string[];
  suggestedNextActions: string[];
  expansionHandles: string[]; // machine-readable keys; expansionIndex is the rendered view
  expansionIndex: string[];
  wordCount: number;
}

export function compile(
  store: Store,
  query: string,
  opts: { limit?: number } = {},
): CompileResult {
  const limit = opts.limit ?? 10;
  const terms = contextSearchTerms(query);
  const anchors = contextAnchorTerms(query);
  const collapsed = collapsedContextHits(store, terms, limit, anchors).hits;
  const hits = collapseProgramWitnesses(store, diversifyContextHits(store, terms, collapsed, limit, anchors)).hits;
  const lines = hits.map((h) =>
    renderMiniIndexLine(h.cell, { expand: h.cell.flags.requiresReview }),
  );
  return { hits, lines };
}

// A standing program writes one witness cell per trip, and each stays active.
// They share the program's title and tags, so for any query near the
// program's topic they match as a block and push authored memory out of the
// packet. A packet needs the program's current read, not its run log: keep
// the newest matching witness per program, at the rank of the best one. The
// log stays reachable through `recall program runs <handle>`.
function programWitnessGroup(cell: Cell): string | undefined {
  if (!cell.owner.startsWith("program:")) return undefined;
  return cell.edgesOut.find((edge) => edge.relation === "derived_from")?.target;
}

const newerWitness = (a: Cell, b: Cell): boolean =>
  a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.key < b.key);

// The newest run is read from the program's incoming derived_from edges, not
// from the fetched hits: with a small limit the newest witness can rank below
// the fetch window, and an older run would then pass as the current read.
function newestProgramWitness(store: Store, group: string, fallback: Cell): Cell {
  let newest = fallback;
  for (const link of store.neighbors(group)) {
    if (link.direction !== "in" || link.edge.relation !== "derived_from") continue;
    if (link.cell.status !== "active" || programWitnessGroup(link.cell) !== group) continue;
    if (newerWitness(link.cell, newest)) newest = link.cell;
  }
  return newest;
}

function collapseProgramWitnesses<T extends SearchHit>(store: Store, hits: T[]): { hits: T[]; collapsed: number } {
  const emitted = new Set<string>();
  const out: T[] = [];
  for (const hit of hits) {
    const group = programWitnessGroup(hit.cell);
    if (group === undefined) {
      out.push(hit);
      continue;
    }
    if (emitted.has(group)) continue;
    emitted.add(group);
    const cell = newestProgramWitness(store, group, hit.cell);
    if (cell.key === hit.cell.key) {
      out.push(hit);
    } else {
      // Keep the rank the program earned; refresh fields derived from the cell.
      const swapped = { ...hit, cell } as T & { effectiveConfidence?: number; challenged?: boolean };
      if ("effectiveConfidence" in hit) swapped.effectiveConfidence = cell.scores.effective;
      if ("challenged" in hit) swapped.challenged = cell.scores.effective < cell.scores.conf * 0.5;
      out.push(swapped);
    }
  }
  // A swapped-in newest run may also be present further down as its own hit.
  const seenKeys = new Set<string>();
  const unique = out.filter((hit) => !seenKeys.has(hit.cell.key) && seenKeys.add(hit.cell.key));
  return { hits: unique, collapsed: hits.length - unique.length };
}

// Collapsing can leave a packet short while more matches exist below the
// fetch limit, so widen the fetch until the packet fills or the store runs
// out. Bounded: three rounds, each three times wider.
function collapsedContextHits(
  store: Store,
  terms: string[],
  limit: number,
  anchors: string[],
): { hits: SearchHit[]; collapsed: number } {
  let fetch = limit;
  let result = collapseProgramWitnesses(store, contextHits(store, terms, fetch, anchors));
  for (let round = 0; round < 3 && result.collapsed > 0 && result.hits.length < limit; round++) {
    fetch *= 3;
    result = collapseProgramWitnesses(store, contextHits(store, terms, fetch, anchors));
  }
  return { hits: result.hits.slice(0, limit), collapsed: result.collapsed };
}

// Keep lexical relevance as the main route. Up to two additional routes
// protect recent, explicitly named subjects from historical duplicate density.
// Eligibility is checked by the store BEFORE its limit (also in a read union).
// Interleaving keeps this evidence visible when the packet budget trims tails.
function diversifyContextHits(store: Store, terms: string[], ranked: RankedHit[], limit: number, anchors: string[]): RankedHit[] {
  const slots = Math.min(2, Math.floor(limit / 4));
  if (terms.length < 2 || slots <= 0) return ranked;
  const recent = store.search(terms.join(" "), {
    limit: slots, minimumShouldMatch: contextMinimumShouldMatch(terms.length),
    anchorTerms: anchors,
    focusOnly: true, subjectOnly: true, order: "recent",
  }).filter(hit => matchesQuerySubject(hit.cell.tags.entities, terms));
  const result = ranked.slice();
  for (let i = 0; i < recent.length; i++) {
    const hit = recent[i]!;
    const existing = result.findIndex(row => row.cell.key === hit.cell.key);
    const position = Math.min(1 + i * 4, result.length);
    if (existing >= 0 && existing <= position) continue;
    if (existing >= 0) result.splice(existing, 1);
    result.splice(position, 0, {
      ...hit, effectiveConfidence: hit.cell.scores.effective,
      challenged: hit.cell.scores.effective < hit.cell.scores.conf * 0.5,
      selection: "recent_subject",
    });
  }
  return result.slice(0, limit);
}

function contextHits(store: Store, terms: string[], limit: number, anchors: string[]): SearchHit[] {
  const options = { limit, minimumShouldMatch: contextMinimumShouldMatch(terms.length), anchorTerms: anchors };
  const query = terms.join(" ");
  if (terms.length > 1) {
    const subjects = store.search(query, { ...options, subjectOnly: true })
      .filter(hit => matchesQuerySubject(hit.cell.tags.entities, terms));
    if (subjects.length > 0) {
      // An explicitly named project beats another project's incidental use of
      // its tool. Keep untagged evidence eligible rather than requiring every
      // historical record to have been tagged correctly. Tags are a preference,
      // not an explicit user filter: preserve a stronger lexical entry point
      // when a shared tool name accidentally matches another cell's identity.
      const lexical = store.search(query, options);
      const untagged = lexical.filter(hit => hit.cell.tags.entities.length === 0);
      const strongest = lexical[0];
      const rescued = strongest && strongest.score > subjects[0]!.score
        && !subjects.some(hit => hit.cell.key === strongest.cell.key)
        && !untagged.some(hit => hit.cell.key === strongest.cell.key) ? [strongest] : [];
      return [...subjects, ...untagged, ...rescued].sort((a, b) => b.score - a.score).slice(0, limit);
    }
  }
  // A lone topic is especially vulnerable to incidental mentions in a large
  // body (for example a program receipt mentioning the tool that produced it).
  // Prefer explicit subject fields; preserve body-only lookup on a true miss.
  if (terms.length === 1) {
    const topic = terms[0]!;
    const focused = store.search(topic, { ...options, limit: Math.max(limit, 30), focusOnly: true });
    // Authored identity tags disambiguate a named subject from memories that
    // mention using it. Compound entity names (e.g. Recall-Personal) retain
    // their parent identity. Untagged corpora keep the lexical fallback.
    const subjects = focused.filter(({ cell }) => cell.tags.entities.some(entity => {
      const name = entity.normalize("NFKC").toLowerCase();
      return name === topic || name.startsWith(`${topic}-`) || name.startsWith(`${topic} `);
    }));
    if (subjects.length > 0) return subjects.slice(0, limit);
    if (focused.length > 0) return focused.slice(0, limit);
  }
  return store.search(query, options);
}

// The cells a compile selected from lexical retrieval (before the graph
// walk), kept beside the packet rather than in it so the packet's shape and
// rendering do not change. compileProjectFirst reads it to decide whether the
// routed graph answered.
const selectedKeys = new WeakMap<ContextPacket, string[]>();

export function selectedKeysOf(packet: ContextPacket): string[] {
  return selectedKeys.get(packet) ?? [];
}

export function compileContext(
  store: Store,
  objective: string,
  opts: ContextCompileOptions = {},
  now: Date = new Date(),
): ContextPacket {
  const limit = opts.limit ?? 10;
  const budget = Math.max(80, opts.budgetWords ?? 900);
  const queryTerms = contextSearchTerms(objective);
  const anchors = contextAnchorTerms(objective);
  const minimumShouldMatch = contextMinimumShouldMatch(queryTerms.length);

  // Wide candidate pool: fetch 30 hits so fusion has room to reorder.
  const wide = collapsedContextHits(store, queryTerms, 30, anchors);
  const wideHits = wide.hits;
  const allKeys = wideHits.map((h) => h.cell.key);
  const dm = degreeMap(store, allKeys);
  const candidates = wideHits.map((h) => ({
    cell: h.cell,
    bm25: h.score,
    degree: dm.get(h.cell.key) ?? 0,
  }));
  // The recent-subject route can reintroduce an older run of a program whose
  // newest run is already selected, so collapse once more after it.
  const fusedHits: RankedHit[] = collapseProgramWitnesses(store, diversifyContextHits(store, queryTerms, fuseCandidates(
    candidates,
    limit,
    now,
    { kindLexicalFactor: TASK_CONTEXT_KIND_FACTOR, taskQuery: objective },
  ), limit, anchors)).hits;
  const graphDepth = Math.max(0, Math.min(4, opts.graphDepth ?? 2));
  const walked = walkAuthoredGraph(store, fusedHits.map((hit) => hit.cell), graphDepth, Math.max(limit * 3, 12));

  const stats = store.stats();
  const packet: ContextPacket = {
    objective: trimWords(objective, 40),
    compilerState: [
      ...(opts.scope ? [`scope=${opts.scope}`] : []),
      ...(anchors.length ? [`identifier_anchors=${anchors.join(",")}; match=any; graph_dependencies_may_expand_beyond_anchors=true`] : []),
      `retrieval=${stats.lexicalBackend}; query="${trimWords(objective, 24)}"; query_terms=${queryTerms.length}; minimum_should_match=${minimumShouldMatch}; selected_cells=${fusedHits.length}; recent_subject_slots=${queryTerms.length >= 2 ? Math.max(0, Math.min(2, Math.floor(limit / 4))) : 0}; budget_words=${budget}`,
      `graph=cells:${stats.cells}, active:${stats.activeCells}, edges:${stats.edges}, indexed:${stats.indexedCells}`,
      `graph_walk=seeded:${fusedHits.length}, discovered:${walked.length}, depth:${graphDepth}; authored edges are the compile map`,
      ...(wide.collapsed > 0
        ? [`program_witnesses=collapsed:${wide.collapsed}; newest matching run kept per program; run log via recall program runs <handle>`]
        : []),
      "policy=ids-first; lexical hits are entry nodes; follow expansion_handles for exact fields",
    ],
    relevantMemory: [],
    activeBeliefs: [],
    conflicts: [],
    dependencies: [],
    risks: [],
    tasks: [],
    cellState: [],
    standingPrograms: [],
    translatedReferences: [],
    referenceParameters: [],
    staleOrLowTrust: [],
    suggestedNextActions: [],
    expansionHandles: [],
    expansionIndex: [],
    wordCount: 0,
  };

  selectedKeys.set(packet, fusedHits.map((hit) => hit.cell.key));
  const programCoverage = discoverProgramCoverage(store, [...fusedHits.map(h => h.cell), ...walked.map(s => s.cell)]);
  const seenChallenges = new Set<string>();
  for (const hit of fusedHits) {
    placeHit(packet, hit, now);
    pushUnique(packet.cellState, cellStateLine(store, hit.cell));
    pushUnique(packet.expansionHandles, hit.cell.key);
    if (opts.includeConflicts !== false) {
      surfaceIncomingChallenges(packet, store, hit.cell, seenChallenges);
    }
    surfaceDependencies(packet, store, hit.cell);
    surfaceStandingPrograms(packet, store, hit.cell, programCoverage);
    surfaceTranslatedReferences(packet, store, hit.cell, {
      inlineReferenceValues: opts.inlineReferenceValues === true,
      includeReferenceParameters: opts.includeReferenceParameters === true,
    });
    // Surface challenged cells (effective < conf * 0.5) as low-trust, in
    // addition to the existing requiresReview / expiry checks.
    surfaceLowTrust(packet, hit.cell, now, hit.challenged);
  }

  // The lexical/fused result is only the doorway. Walk the incident authored
  // edges from those entry nodes and make every discovered node expandable.
  // This restores graph continuity without inlining bodies or allowing compile
  // to become a second answer surface.
  for (const step of walked) {
    pushUnique(packet.expansionHandles, step.cell.key);
    pushUnique(packet.translatedReferences, step.path);
    pushUnique(packet.cellState, cellStateLine(store, step.cell));
    surfaceDependencies(packet, store, step.cell);
    surfaceStandingPrograms(packet, store, step.cell, programCoverage);
    surfaceTranslatedReferences(packet, store, step.cell, {
      inlineReferenceValues: opts.inlineReferenceValues === true,
      includeReferenceParameters: opts.includeReferenceParameters === true,
    });
    surfaceLowTrust(packet, step.cell, now);
  }

  // Health is evaluated on this context, including incident challenges. No
  // global scan or unrelated 1000-cell sampling window is needed.
  if (opts.includeHealth !== false) {
    const contextKeys = new Set([
      ...fusedHits.map((hit) => hit.cell.key),
      ...walked.map((step) => step.cell.key),
    ]);
    surfaceHealth(packet, store, now, seenChallenges, opts.includeNextActions !== false, contextKeys);
  }

  if (opts.includeNextActions !== false && packet.suggestedNextActions.length === 0) {
    packet.suggestedNextActions.push("Expand only the handles needed for exact evidence before writing durable claims.");
  }

  packet.expansionIndex = buildExpansionIndex(store, packet.expansionHandles);
  trimPacket(packet, budget);
  return packet;
}

interface GraphWalkStep {
  cell: Cell;
  path: string;
}

const GRAPH_RELATION_ORDER = [
  "supersedes",
  "depends_on",
  "contradicts",
  "concerns",
  "supports",
  "derived_from",
] as const;

function walkAuthoredGraph(store: Store, seeds: Cell[], maxDepth: number, cap: number): GraphWalkStep[] {
  if (maxDepth <= 0 || cap <= 0) return [];
  const seen = new Set(seeds.map((cell) => cell.key));
  const queue = seeds.map((cell) => ({ cell, depth: 0, trail: cell.handle }));
  const out: GraphWalkStep[] = [];
  while (queue.length > 0 && out.length < cap) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    const links = [...store.neighbors(current.cell.key)].sort((a, b) => {
      const ar = GRAPH_RELATION_ORDER.indexOf(a.edge.relation as (typeof GRAPH_RELATION_ORDER)[number]);
      const br = GRAPH_RELATION_ORDER.indexOf(b.edge.relation as (typeof GRAPH_RELATION_ORDER)[number]);
      return (ar < 0 ? 99 : ar) - (br < 0 ? 99 : br) || a.cell.key.localeCompare(b.cell.key);
    });
    for (const link of links) {
      if (link.cell.status !== "active" || seen.has(link.cell.key)) continue;
      seen.add(link.cell.key);
      const arrow = link.direction === "out" ? ">" : "<";
      const trail = `${current.trail} .${arrow}${link.edge.relation} ${link.cell.handle}`;
      out.push({ cell: link.cell, path: `${trail} [graph_path:${current.depth + 1}]` });
      queue.push({ cell: link.cell, depth: current.depth + 1, trail });
      if (out.length >= cap) break;
    }
  }
  return out;
}

// Categorized, human-scannable view of expansionHandles: the raw key list
// stays machine-readable while this index carries what each key IS, so a
// reader never has to expand blind. Stable sort keeps ranking order within a
// category.
const EXPANSION_CATEGORY: Record<Kind, string> = {
  dec: "decisions",
  bel: "beliefs",
  tsk: "tasks",
  obj: "objectives",
  rsk: "risks",
  obs: "observations",
  ver: "verifications",
  ref: "references",
  hyp: "hypotheses",
  prg: "programs",
};
const EXPANSION_ORDER: Kind[] = ["dec", "bel", "tsk", "obj", "rsk", "obs", "ver", "ref", "hyp", "prg"];

function buildExpansionIndex(store: Store, keys: string[]): string[] {
  const rank = (cell: Cell | undefined): number =>
    cell ? EXPANSION_ORDER.indexOf(cell.kind) : EXPANSION_ORDER.length;
  return keys
    .map((key) => ({ key, cell: store.get(key) }))
    .sort((a, b) => rank(a.cell) - rank(b.cell))
    .map(({ key, cell }) =>
      cell
        ? `${EXPANSION_CATEGORY[cell.kind]}: ${cell.handle} ${quoteString(trimWords(cell.title, 12))} updated(${cell.updatedAt.slice(0, 10)}) [${key}]`
        : key,
    );
}

export function formatContextPacket(packet: ContextPacket): string {
  return [
    `objective:\n${packet.objective}`,
    section("compiler_state", packet.compilerState),
    section("relevant_memory", packet.relevantMemory),
    section("active_beliefs", packet.activeBeliefs),
    section("conflicts", packet.conflicts),
    section("dependencies", packet.dependencies),
    section("risks", packet.risks),
    section("tasks", packet.tasks),
    section("cell_state", packet.cellState),
    section("standing_programs", packet.standingPrograms),
    section("translated_references", packet.translatedReferences),
    section("reference_parameters", packet.referenceParameters),
    section("stale_or_low_trust", packet.staleOrLowTrust),
    section("suggested_next_actions", packet.suggestedNextActions),
    section(
      "expansion_handles",
      packet.expansionIndex,
    ),
  ].join("\n\n");
}

function placeHit(packet: ContextPacket, hit: SearchHit | RankedHit, now: Date): void {
  const route = "selection" in hit && hit.selection === "recent_subject"
    ? "via(recent_subject)" : `score(${round2(hit.score)})`;
  const line = `${renderMiniIndexLine({ ...hit.cell, title: trimWords(hit.cell.title, 20) }, { expand: needsExpansion(hit.cell, now) })} updated(${hit.cell.updatedAt.slice(0, 10)}) ${route} [${hit.cell.kind}:${hit.cell.key}]`;
  switch (hit.cell.kind) {
    case "bel":
      pushUnique(packet.activeBeliefs, line);
      break;
    case "rsk":
      pushUnique(packet.risks, line);
      break;
    case "tsk":
    case "obj":
      pushUnique(packet.tasks, line);
      break;
    default:
      pushUnique(packet.relevantMemory, line);
      break;
  }
}

function cellStateLine(store: Store, cell: Cell): string {
  const inCount = store.neighbors(cell.key).filter((link) => link.direction === "in").length;
  const outCount = cell.edgesOut.length;
  const tags = [
    tagsSummary("topics", cell.tags.topics),
    tagsSummary("entities", cell.tags.entities),
    tagsSummary("lifecycle", cell.tags.lifecycle),
    tagsSummary("quality", cell.tags.quality),
    tagsSummary("subject", cell.tags.subject),
  ].filter(Boolean).join("|");
  const policy = [
    cell.policy.sensitivity !== "public" ? `sensitivity:${cell.policy.sensitivity}` : "",
    cell.policy.expiresAt ? `expires:${cell.policy.expiresAt}` : "",
    cell.policy.reverifyAfter ? `reverify:${cell.policy.reverifyAfter}` : "",
    cell.flags.requiresReview ? "review_required" : "",
  ].filter(Boolean).join(",");
  return `${cell.kind}:${cell.key}; handle=${cell.handle}; state=${cell.status}/conf:${round2(cell.scores.conf)}/eff:${round2(cell.scores.effective)}/unc:${round2(cell.scores.uncertainty)}/concern:${round2(cell.scores.concern)}/curr:${round2(cell.scores.currency)}/sal:${round2(cell.scores.salience)}; facets=${tags || "none"}; rel=in:${inCount},out:${outCount}${policy ? `; policy=${policy}` : ""}`;
}

function surfaceIncomingChallenges(
  packet: ContextPacket,
  store: Store,
  cell: Cell,
  seen: Set<string>,
): void {
  for (const link of store.neighbors(cell.key)) {
    if (link.direction !== "in") continue;
    if (link.edge.relation !== "contradicts" && link.edge.relation !== "concerns") continue;
    if (link.cell.status !== "active") continue;
    const key = `${link.edge.relation}:${link.cell.key}->${cell.key}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pushUnique(
      packet.conflicts,
      `${trimWords(link.cell.title, 12)} ${link.edge.relation} ${trimWords(cell.title, 12)} [${key}]`,
    );
    pushUnique(packet.expansionHandles, link.cell.key);
  }
}

// depends_on is weight-0 (inert in the mass/score walks), so it never surfaces
// through the challenge path. Surface it here as read-side context: what this
// cell rests on, flagged when a dependency is no longer active (superseded/etc),
// which is the signal that a plan is built on a retracted foundation.
function surfaceDependencies(packet: ContextPacket, store: Store, cell: Cell): void {
  for (const e of cell.edgesOut) {
    if (e.relation !== "depends_on") continue;
    const target = store.get(e.target) ?? store.getByHandle(e.target);
    if (!target) continue;
    const flag = target.status !== "active" ? ` [${target.status}]` : "";
    pushUnique(
      packet.dependencies,
      `${trimWords(cell.title, 12)} depends_on ${trimWords(target.title, 12)}${flag} [depends_on:${cell.key}->${target.key}]`,
    );
    pushUnique(packet.expansionHandles, target.key);
  }
}

// Standing programs (R3): for each program key the cell records in
// cell.programs, resolve the prg cell and, when it carries a valid spec, render
// what it guards. paramsSummary shows the operation's salient tuning knobs.
function discoverProgramCoverage(store: Store, selected: Cell[]): Map<string, Cell[]> {
  const coverage = new Map<string, Cell[]>();
  if (selected.length === 0) return coverage;
  const selectedKeys = new Set(selected.map(c => c.key));
  // Discover using the executor's selection contract, without running it or
  // attaching membership. Restrict federated programs to their owning graph.
  let active: Cell[] | undefined;
  const programs = store.activeByKind
    ? store.activeByKind("prg")
    : (active = store.active()).filter(cell => cell.kind === "prg");
  if (programs.length === 0) return coverage;
  const pool = () => active ??= store.active();
  const scopedPools = new Map<string, Cell[]>();
  for (const program of programs) {
    try {
      const spec = programSpecFromCell(program);
      if (!spec) continue;
      const colon = program.key.indexOf(":");
      const prefix = colon < 0 ? "" : program.key.slice(0, colon + 1);
      const inScope = (c: Cell) => !prefix || c.key.startsWith(prefix);
      if (!selected.some(inScope)) continue;
      const qualify = (key: string) => prefix && !key.includes(":") ? prefix + key : key;
      const scopedPool = () => {
        let cells = scopedPools.get(prefix);
        if (!cells) {
          cells = prefix && "activeInGraph" in store && typeof store.activeInGraph === "function"
            ? store.activeInGraph(prefix.slice(0, -1)) as Cell[]
            : pool().filter(inScope);
          scopedPools.set(prefix, cells);
        }
        return cells;
      };
      const scoped = new Proxy(store, {
        get(target, property) {
          if (property === "active") return scopedPool;
          if (property === "get" || property === "getByHandle") return (key: string) => {
            const cell = target[property](qualify(key));
            return cell && inScope(cell) ? cell : undefined;
          };
          if (property === "getHyperedge") return (key: string) => target.getHyperedge(qualify(key));
          if (property === "search") return (query: string, opts: {limit?: number} = {}) =>
            target.search(query, {...opts, limit: target.stats().activeCells}).filter(h => inScope(h.cell)).slice(0, opts.limit ?? 50);
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      for (const member of selectProgramMembers(scoped, program, spec)) {
        if (!selectedKeys.has(member.key)) continue;
        coverage.set(member.key, [...(coverage.get(member.key) ?? []), program]);
      }
    } catch {
      // An invalid historical program cannot break ordinary retrieval.
    }
  }
  return coverage;
}

function surfaceStandingPrograms(packet: ContextPacket, store: Store, cell: Cell, coverage: Map<string, Cell[]>): void {
  const programs = [
    ...(cell.kind === "prg" ? [cell] : []),
    ...(coverage.get(cell.key) ?? []),
    ...cell.programs.map(key => store.get(key)).filter((p): p is Cell => Boolean(p)),
  ];
  for (const program of programs) {
    if (program.status !== "active" || program.kind !== "prg") continue;
    const graphPrefix = program.key.includes(":") ? program.key.slice(0, program.key.indexOf(":") + 1) : "";
    const programHandle = graphPrefix + program.handle;
    if (packet.standingPrograms.some(line => line.includes(`[program:${programHandle}]`))) continue;
    let spec: ProgramSpec | undefined;
    try { spec = programSpecFromCell(program); } catch { continue; }
    if (!spec) continue;
    const last = program.props.lastRun as {createdAt?: string; output?: {tripped?: boolean}} | undefined;
    const state = last?.createdAt
      ? `${last.output?.tripped === true ? "tripped" : "ran"}; last_run=${last.createdAt}`
      : "never-run";
    pushUnique(packet.standingPrograms,
      `${spec.operation}${paramsSummary(spec)} guards "${trimWords(program.title, 8)}" covering ${cell.kind}:${cell.key} [program:${programHandle}] state=${state}`);
    pushUnique(packet.expansionHandles, program.key);
  }
}

function paramsSummary(spec: ProgramSpec): string {
  const params = spec.params ?? {};
  switch (spec.operation) {
    case "watch":
    case "drift":
      return `(delta ${numParam(params.delta, 0.15)})`;
    case "quorum":
      return `(k ${numParam(params.k, 2)}, minEff ${numParam(params.minEff, 0.7)})`;
    case "trend":
      return `(window ${numParam(params.window, 8)}, delta ${numParam(params.delta, 0.1)})`;
    default:
      return "";
  }
}

function numParam(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// The relation order in which translated references are walked. depends_on
// first, then supports, contradicts, concerns.
const TRANSLATED_RELATION_ORDER = ["depends_on", "supports", "contradicts", "concerns"] as const;
const TRANSLATED_REFERENCE_CAP = 6;

// Translated references (per fused hit): render each outgoing edge (in relation
// order) as a resolved or unresolved reference line, capped at 6 with an
// overflow line; then fold in any sourceRefs that carry a "#" path. With
// includeReferenceParameters, resolved path references also emit a detailed
// reference_parameters line.
function surfaceTranslatedReferences(
  packet: ContextPacket,
  store: Store,
  cell: Cell,
  opts: { inlineReferenceValues: boolean; includeReferenceParameters: boolean },
): void {
  const ordered = [...cell.edgesOut].sort(
    (a, b) => relationRank(a.relation) - relationRank(b.relation),
  );
  const lines: string[] = [];
  for (const edge of ordered) {
    if (relationRank(edge.relation) === TRANSLATED_RELATION_ORDER.length) continue;
    const target = store.get(edge.target) ?? store.getByHandle(edge.target);
    if (target) {
      lines.push(
        `${trimWords(cell.title, 12)} ${edge.relation} ${trimWords(target.title, 12)}; handle=${target.handle}`,
      );
      pushUnique(packet.expansionHandles, target.key);
    } else {
      lines.push(
        `${trimWords(cell.title, 12)} ${edge.relation} unresolved reference ${edge.target} [${cell.key}->${edge.target}]`,
      );
    }
  }

  // Fold in any sourceRef that carries a "#" path, resolving via references.ts.
  for (const ref of cell.sourceRefs) {
    if (!ref.includes("#")) continue;
    const parsed = parseCellReference(ref);
    const resolved = resolveCellReference(ref, store);
    if (!resolved.cell) continue;
    const target = resolved.cell;
    let line = `${trimWords(cell.title, 12)} ref ${trimWords(target.title, 12)}; handle=${target.handle}`;
    if (parsed.path && opts.inlineReferenceValues) {
      const view = cellReferenceView(target, ref);
      line += `; value=${JSON.stringify(previewReferenceValue(view.value))}`;
    }
    lines.push(line);
    pushUnique(packet.expansionHandles, target.key);

    if (opts.includeReferenceParameters && parsed.path) {
      const view = cellReferenceView(target, ref);
      const v = view.value;
      const valueKind = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
      pushUnique(
        packet.referenceParameters,
        `${trimWords(cell.title, 12)} ref ${trimWords(target.title, 12)}; handle=${target.key}#${parsed.path}; value_kind=${valueKind}; value=${trimWords(String(JSON.stringify(previewReferenceValue(v))), 28)}; target_state=${target.kind}/${target.status}/conf:${round2(target.scores.conf)}`,
      );
    }
  }

  const capped = lines.slice(0, TRANSLATED_REFERENCE_CAP);
  for (const line of capped) pushUnique(packet.translatedReferences, line);
  if (lines.length > TRANSLATED_REFERENCE_CAP) {
    pushUnique(
      packet.translatedReferences,
      `${trimWords(cell.title, 12)} has ${lines.length} more references; expand ${cell.key} for the rest`,
    );
  }
}

function relationRank(relation: string): number {
  const idx = TRANSLATED_RELATION_ORDER.indexOf(relation as (typeof TRANSLATED_RELATION_ORDER)[number]);
  return idx === -1 ? TRANSLATED_RELATION_ORDER.length : idx;
}

// Health signals: analyze the selected context and merge its top findings into
// the existing packet sections. Challenges dedup against the same challenge-key
// set surfaceIncomingChallenges uses, so a health-sourced conflict never
// duplicates one already surfaced from the graph walk.
function surfaceHealth(
  packet: ContextPacket,
  store: Store,
  now: Date,
  seenChallenges: Set<string>,
  includeNextActions: boolean,
  contextKeys: Set<string>,
): void {
  const report = analyzeContext(store, contextKeys, now);
  const beliefs = report.beliefs.filter(
    (belief) => contextKeys.has(belief.key) && belief.recommendation !== "trust",
  );
  const challenges = report.contradictions.filter(
    (finding) => contextKeys.has(finding.sourceKey) || contextKeys.has(finding.targetKey),
  );
  const contradictionCount = challenges.filter(finding => finding.relation === "contradicts").length;
  const concernCount = challenges.length - contradictionCount;
  const stale = report.stale.filter((finding) => contextKeys.has(finding.key));
  packet.compilerState.push(
    `health=scope:context, beliefs:${beliefs.length}, contradictions:${contradictionCount}, concerns:${concernCount}, stale:${stale.length}`,
  );

  for (const belief of beliefs.slice(0, 6)) {
    pushUnique(
      packet.activeBeliefs,
      `${trimWords(belief.title, 12)}: recommendation=${belief.recommendation}, confidence=${belief.conf}, contradiction=${belief.contradiction} [bel:${belief.key}]`,
    );
  }

  for (const challenge of challenges.slice(0, 6)) {
    const key = `${challenge.relation}:${challenge.sourceKey}->${challenge.targetKey}`;
    if (seenChallenges.has(key)) continue;
    seenChallenges.add(key);
    pushUnique(
      packet.conflicts,
      `${trimWords(challenge.sourceTitle, 12)} ${challenge.relation} ${trimWords(challenge.targetTitle, 12)} [${key}]`,
    );
  }

  for (const finding of stale.slice(0, 6)) {
    pushUnique(
      packet.staleOrLowTrust,
      `${trimWords(finding.title, 12)}: ${finding.reason}; severity=${finding.severity} [stale:${finding.key}]`,
    );
  }

  if (includeNextActions) {
    for (const action of challengeReviewActions(challenges, "context")) pushUnique(packet.suggestedNextActions, action);
    const worstStale = stale[0];
    if (worstStale) {
      pushUnique(
        packet.suggestedNextActions,
        `Reverify ${stale.length} stale context cell(s), starting with ${worstStale.title} (${worstStale.key}, severity ${worstStale.severity}).`,
      );
    }
    const topBelief = beliefs[0];
    if (topBelief) {
      pushUnique(
        packet.suggestedNextActions,
        `Reassess context belief "${topBelief.title}" (${topBelief.key}): recommendation is ${topBelief.recommendation}.`,
      );
    }
  }
}

function surfaceLowTrust(packet: ContextPacket, cell: Cell, now: Date, challenged?: boolean): void {
  const effectiveCollapsed = challenged ?? cell.scores.effective < cell.scores.conf * 0.5;
  if (!needsExpansion(cell, now) && !effectiveCollapsed) return;
  const reasons = [
    cell.flags.requiresReview ? "requires_review" : "",
    effectiveCollapsed ? "effective_confidence_collapsed" : "",
    elapsed(cell.policy.reverifyAfter, now) ? `reverify_after:${cell.policy.reverifyAfter}` : "",
    elapsed(cell.policy.expiresAt, now) ? `expires_at:${cell.policy.expiresAt}` : "",
  ].filter(Boolean);
  pushUnique(packet.staleOrLowTrust, `${cell.handle}: ${reasons.join(",")} [${cell.kind}:${cell.key}]`);
}

function elapsed(deadline: string | null | undefined, now: Date): boolean {
  return Boolean(deadline && Date.parse(deadline) <= now.getTime());
}

function needsExpansion(cell: Cell, now: Date): boolean {
  return cell.flags.requiresReview || elapsed(cell.policy.reverifyAfter, now) || elapsed(cell.policy.expiresAt, now);
}

// Hints teach the writer what kind of cell or edge fills a section that came
// back empty; sections without a hint keep the bare "- none".
const SECTION_HINTS: Record<string, string> = {
  active_beliefs: "populated by bel cells",
  conflicts: "populated by contradicts edges",
  dependencies: "populated by depends_on edges",
  risks: "populated by rsk cells",
  tasks: "populated by tsk cells",
};

function section(name: string, lines: string[]): string {
  if (lines.length === 0) {
    const hint = SECTION_HINTS[name];
    return `${name}:\n- none${hint ? ` (${hint})` : ""}`;
  }
  return `${name}:\n${lines.map((line) => `- ${line}`).join("\n")}`;
}

function tagsSummary(label: string, values: string[] | undefined): string {
  if (!values || values.length === 0) return "";
  return `${label}:${values.slice(0, 2).join(",")}`;
}

function pushUnique(lines: string[], line: string): void {
  if (!lines.includes(line)) lines.push(line);
}

function trimPacket(packet: ContextPacket, budget: number): void {
  // Discard redundant detail and graph fanout before primary retrieval rows.
  // The raw key list remains a complete traversal map; the rendered index is
  // independently budgeted. Conflict, risk, stale, and program routes survive.
  const detail = ["referenceParameters", "cellState", "translatedReferences"] as const;
  const primary = ["relevantMemory", "activeBeliefs", "tasks"] as const;
  const expansionRank = (line: string) => packet.expansionHandles.findIndex(key => line.endsWith(`[${key}]`));
  while (countPacketWords(packet) > budget) {
    const extra = detail.find(name => packet[name].length > 0);
    if (extra) { packet[extra].pop(); continue; }
    if (packet.expansionIndex.length > 0) {
      // Rendering groups by kind, but trimming must use retrieval/traversal
      // priority, not privilege whichever category happens to render first.
      const last = packet.expansionIndex.reduce((worst, line, i, lines) =>
        expansionRank(line) > expansionRank(lines[worst]!) ? i : worst, 0);
      packet.expansionIndex.splice(last, 1);
      continue;
    }
    if (packet.suggestedNextActions.length > 0) { packet.suggestedNextActions.pop(); continue; }
    const removableDependency = packet.dependencies.map(line => !/\[(superseded|annexed)\]/.test(line)).lastIndexOf(true);
    if (removableDependency >= 0) { packet.dependencies.splice(removableDependency, 1); continue; }
    const row = primary.find(name => packet[name].length > 1);
    if (row) { packet[row].pop(); continue; }
    break;
  }
  if (countPacketWords(packet) > budget) {
    // A tiny budget can be smaller than even the audit skeleton, or required
    // warnings alone. Report the exception; never claim a false word count.
    packet.compilerState.push("budget_overflow_words=0; protected_routes_preserved=true");
    packet.compilerState[packet.compilerState.length - 1] = `budget_overflow_words=${countPacketWords(packet) - budget}; protected_routes_preserved=true`;
  }
  packet.wordCount = countPacketWords(packet);
}

function countPacketWords(packet: ContextPacket): number {
  return countWords(formatContextPacket(packet));
}

function countWords(value: string): number {
  return value.trim() === "" ? 0 : value.trim().split(/\s+/).length;
}

function trimWords(value: string, maxWords: number): string {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return value.trim();
  return `${words.slice(0, maxWords).join(" ")}...`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
