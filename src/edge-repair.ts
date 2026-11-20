// Structural migration for legacy handle-valued edge targets. Preserve authored
// claims, weights and lifecycle state; report ambiguous intent without guessing.
import { neighborMass } from "./mass.js";
import { effectiveConfidence } from "./scores.js";
import { AmbiguousHandleError, type SqliteStore } from "./store.js";
import type { Cell, Edge } from "./types.js";

export interface EdgeRepairReport {
  schemaVersion: "recall.edge-repair.v1";
  applied: boolean;
  scannedCells: number;
  changedCells: number;
  changes: { source: string; relation: Edge["relation"]; from: string; to: string }[];
  unresolved: { source: string; relation: Edge["relation"]; target: string; reason: "missing" | "ambiguous" | "conflicting-weight" }[];
}

/** Dry-run by default. Applying the same repair twice is a no-op. */
export function repairEdgeTargets(store: SqliteStore, options: { apply?: boolean } = {}): EdgeRepairReport {
  const run = (): EdgeRepairReport => {
    const cells = store.all();
    const byKey = new Map(cells.map(cell => [cell.key, cell]));
    const report: EdgeRepairReport = {
      schemaVersion: "recall.edge-repair.v1", applied: options.apply === true,
      scannedCells: cells.length, changedCells: 0, changes: [], unresolved: [],
    };
    const updates: Cell[] = [];
    const affected = new Set<string>();
    for (const cell of cells) {
      let changed = false;
      const edges = cell.edgesOut.map(edge => {
        if (byKey.has(edge.target)) return edge;
        let target: Cell | undefined;
        try { target = store.getByHandle(edge.target); }
        catch (error) {
          if (!(error instanceof AmbiguousHandleError)) throw error;
          report.unresolved.push({ source: cell.key, relation: edge.relation, target: edge.target, reason: "ambiguous" });
          return edge;
        }
        if (!target) {
          report.unresolved.push({ source: cell.key, relation: edge.relation, target: edge.target, reason: "missing" });
          return edge;
        }
        const duplicate = cell.edgesOut.find(other => other.relation === edge.relation && other.target === target.key);
        if (duplicate && duplicate.weight !== edge.weight) {
          report.unresolved.push({ source: cell.key, relation: edge.relation, target: edge.target, reason: "conflicting-weight" });
          return edge;
        }
        report.changes.push({ source: cell.key, relation: edge.relation, from: edge.target, to: target.key });
        affected.add(target.key);
        changed = true;
        return { ...edge, target: target.key };
      });
      if (changed) {
        const unique = new Map(edges.map(edge => [`${edge.relation}:${edge.target}`, edge]));
        updates.push({ ...cell, edgesOut: [...unique.values()] });
      }
    }
    report.changedCells = updates.length;
    if (options.apply) {
      for (const cell of updates) store.put(cell);
      const refreshed = [...affected].map(key => {
        const cell = store.get(key)!;
        const mass = neighborMass(store, key);
        cell.scores.effective = effectiveConfidence({ stated: cell.scores.conf,
          calibration: cell.scores.actorCalibration, ...mass });
        return cell;
      });
      for (const cell of refreshed) store.put(cell);
    }
    return report;
  };
  return options.apply ? store.atomic(run) : run();
}
