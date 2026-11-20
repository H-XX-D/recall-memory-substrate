// Lazy expansion for an R4 context packet handle. Packets stay ID-first; exact
// cell content and field previews are pulled only when the caller expands one.
import { cellFieldPath, selectField } from "./resolve.js";
import type { Cell, NeighborLink, Store } from "./types.js";

export interface CellContext {
  cell: Cell;
  requestedField?: {
    path: string;
    value: unknown;
    preview: string;
  };
  footprint: {
    titleWords: number;
    summaryWords: number;
    bodyWords: number;
    serializedBytes: number;
    tagCount: number;
    sourceRefCount: number;
    outgoingEdges: number;
    incomingEdges: number;
    connectedCells: number;
  };
  incoming: NeighborLink[];
  outgoing: NeighborLink[];
  derivedFrom: string[]; // keys this cell was derived_from (outgoing provenance)
  derivations: string[]; // keys derived_from this cell (incoming provenance)
  expansionHandles: string[];
}

export function inspectCell(store: Store, handle: string): CellContext {
  const parsed = parseExpansionHandle(handle);
  const cell = resolveCell(store, parsed.target);
  if (!cell) throw new Error(`Unknown cell: ${parsed.target}`);
  const requestedValue = parsed.path ? selectField(cell, cellFieldPath(parsed.path)) : undefined;
  if (parsed.path && requestedValue === undefined) throw new Error(`Unknown cell field: ${parsed.path.join(".")}`);
  const neighbors = store.neighbors(cell.key);
  const incoming = neighbors.filter((link) => link.direction === "in");
  const outgoing = neighbors.filter((link) => link.direction === "out");
  // derived_from is a provenance marker (weight 0, no score effect). Surface both
  // directions so a caller can trace where a cell came from and what came from it.
  const derivedFrom = outgoing.filter((l) => l.edge.relation === "derived_from").map((l) => l.cell.key);
  const derivations = incoming.filter((l) => l.edge.relation === "derived_from").map((l) => l.cell.key);
  const expansionHandles = [...new Set(neighbors.map((link) => link.cell.key))];
  return {
    cell,
    requestedField: parsed.path
      ? {
          path: parsed.path.join("."),
          value: requestedValue,
          preview: previewValue(requestedValue),
        }
      : undefined,
    footprint: {
      titleWords: countWords(cell.title),
      summaryWords: countWords(cell.summary ?? ""),
      bodyWords: countWords(cell.body),
      serializedBytes: Buffer.byteLength(JSON.stringify(cell), "utf8"),
      tagCount: countTags(cell),
      sourceRefCount: cell.sourceRefs.length,
      outgoingEdges: outgoing.length,
      incomingEdges: incoming.length,
      connectedCells: expansionHandles.length,
    },
    incoming,
    outgoing,
    derivedFrom,
    derivations,
    expansionHandles,
  };
}

/** Agent-facing projection: exact fields or one cell plus addressable neighbors. */
export function cellExpansionView(context: CellContext, options: {
  summary?: boolean;
  neighborLimit?: number;
  neighborOffset?: number;
} = {}) {
  const c = context.cell;
  const identity = { id: c.key, handle: c.handle, status: c.status };
  if (context.requestedField) return { ...identity, requestedField: context.requestedField };
  const limit = options.neighborLimit ?? 20;
  const offset = options.neighborOffset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("neighborLimit must be an integer from 1 to 100");
  if (!Number.isInteger(offset) || offset < 0) throw new Error("neighborOffset must be a nonnegative integer");
  const rank = (link: NeighborLink) => {
    const order = ["supersedes", "contradicts", "concerns", "depends_on", "derived_from", "supports"];
    return (link.cell.status === "active" ? 0 : 10) + order.indexOf(link.edge.relation);
  };
  const links = [...context.incoming, ...context.outgoing].sort((a, b) =>
    rank(a) - rank(b) || a.cell.key.localeCompare(b.cell.key) ||
    a.direction.localeCompare(b.direction) || a.edge.relation.localeCompare(b.edge.relation));
  const page = links.slice(offset, offset + limit);
  return {
    ...identity, kind: c.kind, title: c.title, summary: c.summary,
    ...(options.summary ? {} : { body: c.body }),
    scores: c.scores, flags: c.flags, tags: c.tags, scope: c.scope,
    provenance: c.provenance, sourceRefs: c.sourceRefs, policy: c.policy,
    createdAt: c.createdAt, updatedAt: c.updatedAt,
    // Preserve the existing MCP field; paginated neighbors add incoming evidence.
    edgesOut: c.edgesOut, lineage: c.lineage, programs: c.programs,
    footprint: context.footprint,
    relationships: page.map(link => ({
      id: link.cell.key, handle: link.cell.handle, title: link.cell.title,
      kind: link.cell.kind, status: link.cell.status, effective: link.cell.scores.effective,
      direction: link.direction, relation: link.edge.relation, weight: link.edge.weight,
    })),
    neighborhood: { total: links.length, offset, limit, nextOffset: offset + limit < links.length ? offset + limit : null },
    expansionHandles: [...new Set(page.map(link => link.cell.key))],
  };
}

// Resolve a cell reference the way an agent supplies it: a full key, an id
// prefix (>=4 hex), a handle, or a graph-qualified address (graph:uuid). This is
// the fix for the recall_cell id-format gap (927f3e06): the read path accepts
// every id form the CLI and peek accept, not only full graph:uuid addresses.
export function resolveCell(store: Store, ref: string): Cell | undefined {
  let r = ref.trim();
  if (!r) return undefined;
  if (r.startsWith("recall://cell/")) {
    const parts = r.slice("recall://cell/".length).split("/").filter(Boolean).map(decodeURIComponent);
    r = parts.length > 1 ? `${parts[0]}:${parts.at(-1)}` : parts[0] ?? "";
  }
  // graph-qualified address (graph:uuid): resolve on the part after the colon.
  const bare = r.includes(":") ? r.slice(r.indexOf(":") + 1).trim() : r;
  if (store.graphName && r.includes(":") && r.slice(0, r.indexOf(":")) !== store.graphName) return undefined;
  const local = store.lexicalBackend() !== "federated";
  const exact = store.get(r) ?? (local ? store.get(bare) : undefined);
  if (exact) return exact;
  const byHandle = store.getByHandle(r) ?? (local ? store.getByHandle(bare) : undefined);
  if (byHandle) return byHandle;
  // id prefix: a unique hex prefix (>=4 chars) resolves; an ambiguous one
  // errors. Federated union keys are graph-prefixed (home:<uuid>), so the
  // prefix matches the core after any graph qualifier, and a graph-qualified
  // ref (home:1c7fdd22) narrows the match to that graph.
  if (/^[a-f0-9]{4,}$/i.test(bare)) {
    const refGraph = r.includes(":") ? r.slice(0, r.indexOf(":")).trim() : undefined;
    const matches = store.findByKeyPrefix?.(local ? bare : r, 2) ?? store.all().filter((c) => {
      const sep = c.key.indexOf(":");
      const cellGraph = sep >= 0 ? c.key.slice(0, sep) : undefined;
      const core = sep >= 0 ? c.key.slice(sep + 1) : c.key;
      if (refGraph !== undefined && cellGraph !== undefined && refGraph !== cellGraph) return false;
      return core.startsWith(bare);
    });
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`ambiguous cell id prefix: ${bare} (multiple matches); use a longer or graph-qualified ID`);
    }
  }
  return undefined;
}

function parseExpansionHandle(value: string): { target: string; path?: string[] } {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("cell expansion handle is required");
  const [target, rawPath] = trimmed.split("#", 2);
  if (!target) throw new Error("cell expansion target is required");
  if (!rawPath) return { target };
  const path = rawPath.split(rawPath.includes(".") ? "." : "-").filter(Boolean);
  if (path.length === 0) throw new Error("cell expansion field path is required");
  return { target, path };
}

function countTags(cell: Cell): number {
  return Object.values(cell.tags).reduce((sum, values) => sum + (Array.isArray(values) ? values.length : 0), 0);
}

function countWords(value: string): number {
  return value.trim() === "" ? 0 : value.trim().split(/\s+/).length;
}

function previewValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") return value.length > 120 ? `${value.slice(0, 117)}...` : value;
  const serialized = JSON.stringify(value) ?? String(value);
  return serialized.length > 120 ? `${serialized.slice(0, 117)}...` : serialized;
}
