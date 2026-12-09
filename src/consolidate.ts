// consolidate.ts: fold graphs that should not exist on their own into the
// project that covers them.
//
// A linked git worktree (git worktree add) is part of its main repository, so
// a worktree registered as its own project splits one project's memory across
// many empty graphs. A folder registered inside another registered project is
// the same shape, but it may be deliberate, so it is only folded on request.
//
// Folding is a restore-style copy, the same store.put path archive import
// uses: cells keep their keys, provenance and authored edges; a key the parent
// already holds is left alone; per-graph runtime snapshots (memory health and
// eval runs, which describe the child graph only) are not carried over. The
// child registration is then removed and its database, WAL sidecars included,
// is moved to RECALL_HOME/archive. Nothing is deleted. Before the first change
// the registry and each receiving database are snapshotted into the archive.
import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import {
  findProjectForCwd,
  gitWorktreeInfo,
  listProjects,
  projectRouteDir,
  registerProject,
  slugify,
  type ProjectRecord,
} from "./routing.js";
import { SqliteStore } from "./store.js";
import type { Cell } from "./types.js";

export type FoldReason = "linked-worktree" | "nested-folder";

export interface ConsolidationFold {
  child: ProjectRecord;
  parent: ProjectRecord;
  reason: FoldReason;
  /** True when the parent is the repository's main tree and is not registered yet. */
  parentPlanned?: boolean;
  cells: { merge: number; duplicate: number; snapshot: number };
  edges: number;
  semanticVectors: number;
  hyperedges: number;
  archivedTo?: string;
}

export interface ConsolidationReport {
  applied: boolean;
  folds: ConsolidationFold[];
  /** Nested folders left alone because includeNested was not set. */
  held: ConsolidationFold[];
  backupDir?: string;
  manifest?: string;
}

export interface ConsolidationOptions {
  registryDb: string;
  archiveDir: string;
  apply?: boolean;
  includeNested?: boolean;
  now?: string;
}

/** Runtime snapshots that describe one graph and are recomputed per graph. */
export function isGraphSnapshot(cell: Pick<Cell, "key">): boolean {
  return /^drv_(memory_health|eval_run)_/.test(cell.key);
}

interface Candidate {
  child: ProjectRecord;
  parent: ProjectRecord;
  reason: FoldReason;
  parentPlanned: boolean;
}

export function consolidateProjects(opts: ConsolidationOptions): ConsolidationReport {
  const now = opts.now ?? new Date().toISOString();
  const apply = opts.apply === true;
  const projects = listProjects(opts.registryDb);
  const candidates = classify(projects, opts.registryDb);

  const folding = new Map<string, Candidate>();
  const held: Candidate[] = [];
  for (const candidate of candidates) {
    if (candidate.reason === "nested-folder" && !opts.includeNested) held.push(candidate);
    else folding.set(candidate.child.slug, candidate);
  }
  // A parent that is itself being folded hands its children on to its own parent.
  for (const candidate of folding.values()) {
    const seen = new Set([candidate.child.slug]);
    while (folding.has(candidate.parent.slug) && !seen.has(candidate.parent.slug)) {
      seen.add(candidate.parent.slug);
      const next = folding.get(candidate.parent.slug)!;
      candidate.parent = next.parent;
      candidate.parentPlanned = next.parentPlanned;
    }
  }

  const ordered = [...folding.values()].sort((a, b) => b.child.rootPath.length - a.child.rootPath.length || a.child.slug.localeCompare(b.child.slug));
  const report: ConsolidationReport = {
    applied: apply,
    folds: ordered.map(c => plan(c)),
    held: held.map(c => plan(c)),
  };
  if (!apply || report.folds.length === 0) return report;

  const stamp = now.replace(/[:.]/g, "-");
  const backupDir = join(opts.archiveDir, `${stamp}-backup`);
  mkdirSync(backupDir, { recursive: true });
  snapshot(opts.registryDb, join(backupDir, basename(opts.registryDb)));
  const parents = new Map<string, ProjectRecord>();
  for (const fold of report.folds) if (!fold.parentPlanned) parents.set(fold.parent.dbPath, fold.parent);
  for (const parent of parents.values()) {
    if (existsSync(parent.dbPath)) snapshot(parent.dbPath, join(backupDir, basename(parent.dbPath)));
  }
  report.backupDir = backupDir;

  for (const fold of report.folds) {
    if (fold.parentPlanned) {
      fold.parent = registerProject({ root: fold.parent.rootPath }, now, opts.registryDb);
      fold.parentPlanned = false;
    }
    const counts = merge(fold.child.dbPath, fold.parent.dbPath, true);
    Object.assign(fold, counts);
    unregister(opts.registryDb, fold.child.slug);
    fold.archivedTo = archiveDatabase(fold.child.dbPath, opts.archiveDir, `${stamp}-${fold.child.slug}`);
  }
  report.manifest = join(opts.archiveDir, `${stamp}-consolidation.json`);
  writeFileSync(report.manifest, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

function classify(projects: ProjectRecord[], registryDb: string): Candidate[] {
  const out: Candidate[] = [];
  for (const child of projects) {
    const others = projects.filter(p => p.slug !== child.slug);
    const info = existsSync(child.rootPath) ? gitWorktreeInfo(child.rootPath) : null;
    if (info?.linked && info.mainRoot) {
      const parent = findProjectForCwd(projectRouteDir(child.rootPath), others);
      if (parent) {
        out.push({ child, parent, reason: "linked-worktree", parentPlanned: false });
      } else {
        out.push({ child, parent: plannedProject(info.mainRoot, registryDb), reason: "linked-worktree", parentPlanned: true });
      }
      continue;
    }
    const parentDir = dirname(child.rootPath);
    if (parentDir === child.rootPath) continue;
    const parent = findProjectForCwd(parentDir, others);
    if (parent) out.push({ child, parent, reason: "nested-folder", parentPlanned: false });
  }
  return out;
}

function plannedProject(root: string, registryDb: string): ProjectRecord {
  const slug = slugify(basename(root));
  return { slug, rootPath: root, dbPath: join(dirname(registryDb), `${slug}.sqlite3`), description: null, createdAt: "" };
}

function plan(candidate: Candidate): ConsolidationFold {
  const counts = existsSync(candidate.child.dbPath)
    ? merge(candidate.child.dbPath, candidate.parentPlanned ? null : candidate.parent.dbPath, false)
    : { cells: { merge: 0, duplicate: 0, snapshot: 0 }, edges: 0, semanticVectors: 0, hyperedges: 0 };
  return {
    child: candidate.child,
    parent: candidate.parent,
    reason: candidate.reason,
    ...(candidate.parentPlanned ? { parentPlanned: true } : {}),
    ...counts,
  };
}

type MergeCounts = Pick<ConsolidationFold, "cells" | "edges" | "semanticVectors" | "hyperedges">;

function merge(childPath: string, parentPath: string | null, apply: boolean): MergeCounts {
  const counts: MergeCounts = { cells: { merge: 0, duplicate: 0, snapshot: 0 }, edges: 0, semanticVectors: 0, hyperedges: 0 };
  const child = new SqliteStore(childPath);
  let parent: SqliteStore | null = null;
  try {
    // A dry run only reads: a parent database that does not exist yet stays
    // absent, and every child cell counts as a merge.
    if (parentPath && (apply || existsSync(parentPath))) {
      mkdirSync(dirname(parentPath), { recursive: true });
      parent = new SqliteStore(parentPath);
    }
    const target = parent;
    const run = () => {
      const merged = new Set<string>();
      for (const cell of child.all()) {
        if (isGraphSnapshot(cell)) {
          counts.cells.snapshot += 1;
          continue;
        }
        if (target?.get(cell.key)) {
          counts.cells.duplicate += 1;
          continue;
        }
        counts.cells.merge += 1;
        counts.edges += cell.edgesOut.length;
        merged.add(cell.key);
        if (apply) target!.put(cell);
      }
      for (const key of merged) {
        const vector = child.getSemanticVector(key);
        if (vector && !target?.getSemanticVector(key)) {
          counts.semanticVectors += 1;
          if (apply) target!.putSemanticVector(vector);
        }
      }
      for (const hyperedge of child.listHyperedges(100_000)) {
        if (target?.getHyperedge(hyperedge.id)) continue;
        counts.hyperedges += 1;
        if (apply) target!.putHyperedge(hyperedge);
      }
    };
    if (apply && target) target.atomic(run);
    else run();
    return counts;
  } finally {
    parent?.close();
    child.close();
  }
}

function unregister(registryDb: string, slug: string): void {
  const db = new DatabaseSync(registryDb);
  try {
    db.prepare("DELETE FROM projects WHERE slug = ?").run(slug);
  } finally {
    db.close();
  }
}

// A consistent single-file copy, WAL contents included.
function snapshot(source: string, target: string): void {
  const db = new DatabaseSync(source);
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

function archiveDatabase(dbPath: string, archiveDir: string, name: string): string {
  mkdirSync(archiveDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // a busy checkpoint leaves the WAL in place; it moves with the database below
  } finally {
    db.close();
  }
  const target = join(archiveDir, `${name}.sqlite3`);
  for (const suffix of ["", "-wal", "-shm"]) {
    const from = `${dbPath}${suffix}`;
    if (existsSync(from)) move(from, `${target}${suffix}`);
  }
  return target;
}

function move(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    copyFileSync(from, to);
    unlinkSync(from);
  }
}
