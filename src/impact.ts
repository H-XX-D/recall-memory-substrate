// Dependency-aware impact tracing for a tripped cell. This is deliberately
// narrower than an undirected graph walk: only authored directions that mean
// "this cell can affect that cell" propagate transitively. Shared source refs
// and hyperedges are reported as one-hop attachments because they establish a
// review obligation without inventing a causal direction.
import { resolveCell } from "./cell-context.js";
import type { Cell, NeighborLink, Relation, Store } from "./types.js";

export type ImpactVia = Relation | "shared_source_ref" | "hyperedge";

export interface ImpactTarget {
  key: string;
  handle: string;
  title: string;
  depth: number;
  via: ImpactVia;
  path: string[];
  detail?: string;
}

export interface ImpactReport {
  root: Pick<Cell, "key" | "handle" | "title" | "sourceRefs">;
  affected: ImpactTarget[];
  attached: ImpactTarget[];
  maxDepth: number;
  limit: number;
  truncated: boolean;
}

export interface ImpactOptions {
  maxDepth?: number;
  limit?: number;
}

const PROPAGATING_OUT = new Set<Relation>(["supports", "contradicts", "concerns"]);
const PROPAGATING_IN = new Set<Relation>(["depends_on", "derived_from"]);
const RELATION_ORDER: ImpactVia[] = [
  "depends_on",
  "derived_from",
  "supports",
  "contradicts",
  "concerns",
  "shared_source_ref",
  "hyperedge",
];

/**
 * Trace what must be reviewed when `ref` trips.
 *
 * Authored edge meaning:
 * - A depends_on B / A derived_from B: B trips -> A is downstream.
 * - A supports|contradicts|concerns B: A trips -> B is affected.
 * - shared source refs and hyperedges are attached, but not assumed causal.
 */
export function traceImpact(store: Store, ref: string, options: ImpactOptions = {}): ImpactReport {
  const root = resolveCell(store, ref);
  if (!root) throw new Error(`Unknown cell: ${ref}`);
  const maxDepth = boundedInt(options.maxDepth, 4, 1, 12);
  const limit = boundedInt(options.limit, 50, 1, 500);
  const seen = new Set([root.key]);
  const queue: Array<{ cell: Cell; depth: number; path: string[] }> = [
    { cell: root, depth: 0, path: [root.key] },
  ];
  const affected: ImpactTarget[] = [];
  let truncated = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const candidates = propagationCandidates(store, current.cell);
    if (current.depth >= maxDepth) {
      if (candidates.some((link) => !seen.has(link.cell.key))) truncated = true;
      continue;
    }
    for (const link of candidates) {
      if (seen.has(link.cell.key)) continue;
      if (affected.length >= limit) {
        truncated = true;
        break;
      }
      seen.add(link.cell.key);
      const path = [...current.path, link.cell.key];
      affected.push(target(link.cell, current.depth + 1, link.edge.relation, path));
      queue.push({ cell: link.cell, depth: current.depth + 1, path });
    }
  }

  const attached: ImpactTarget[] = [];
  const remaining = () => limit - affected.length - attached.length;
  const attachmentSeen = new Set(seen);
  const appendAttachments = (candidates: ImpactTarget[]): void => {
    for (const candidate of candidates) {
      if (attachmentSeen.has(candidate.key)) continue;
      if (remaining() <= 0) {
        truncated = true;
        continue;
      }
      attachmentSeen.add(candidate.key);
      attached.push(candidate);
    }
  };

  const replacements = store.neighbors(root.key)
    .filter((link) => link.direction === "in" && link.edge.relation === "supersedes")
    .filter((link) => link.cell.status === "active")
    .sort((a, b) => a.cell.key.localeCompare(b.cell.key));
  appendAttachments(replacements.map((link) =>
    target(link.cell, 1, "supersedes", [root.key, link.cell.key], "active replacement")));

  const rootRefs = new Set(root.sourceRefs.filter(Boolean));
  if (rootRefs.size > 0) {
    const peers = store.active()
      .map((cell) => ({ cell, refs: cell.sourceRefs.filter((sourceRef) => rootRefs.has(sourceRef)) }))
      .filter(({ refs }) => refs.length > 0)
      .sort((a, b) => a.cell.key.localeCompare(b.cell.key));
    appendAttachments(peers.map(({ cell, refs }) =>
      target(cell, 1, "shared_source_ref", [root.key, cell.key], refs.join(", "))));
  }

  const hyperedgeTargets: ImpactTarget[] = [];
  const memberships = store.hyperedgesForCell(root.key, 500)
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const hyperedge of memberships) {
    const members = [...hyperedge.members].sort((a, b) => a.ordinal - b.ordinal || a.key.localeCompare(b.key));
    for (const member of members) {
      const cell = store.get(member.key);
      if (!cell || cell.status !== "active") continue;
      hyperedgeTargets.push(target(
        cell,
        1,
        "hyperedge",
        [root.key, cell.key],
        `${hyperedge.id}: ${hyperedge.title}`,
      ));
    }
  }
  appendAttachments(hyperedgeTargets);

  return {
    root: { key: root.key, handle: root.handle, title: root.title, sourceRefs: root.sourceRefs },
    affected,
    attached,
    maxDepth,
    limit,
    truncated,
  };
}

function propagationCandidates(store: Store, cell: Cell): NeighborLink[] {
  return store.neighbors(cell.key)
    .filter((link) => link.cell.status === "active")
    .filter((link) =>
      (link.direction === "in" && PROPAGATING_IN.has(link.edge.relation))
      || (link.direction === "out" && PROPAGATING_OUT.has(link.edge.relation)))
    .sort((a, b) =>
      RELATION_ORDER.indexOf(a.edge.relation) - RELATION_ORDER.indexOf(b.edge.relation)
      || a.cell.key.localeCompare(b.cell.key));
}

function target(
  cell: Cell,
  depth: number,
  via: ImpactVia,
  path: string[],
  detail?: string,
): ImpactTarget {
  return {
    key: cell.key,
    handle: cell.handle,
    title: cell.title,
    depth,
    via,
    path,
    ...(detail ? { detail } : {}),
  };
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`impact option must be an integer in [${min}, ${max}]: ${value}`);
  }
  return value;
}
