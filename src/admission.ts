// R1 admission gate: the firewall a write is forced through before it becomes a
// cell. Sequences the store-free checks and assembles the verdict.
//
//   validate (R0 schema)  -> reject on any structural issue
//   screenFindings        -> flag credentials (sensitivity: secret) and downgrade exposed public writes
//   attenuateConfidence   -> cap unsupported high confidence
//   buildCell (R0)        -> scaffold the full cell from the attenuated proposal
//   calibrate             -> fold the actor's track record into effective
//
// supportMass / challengeMass are 0 here: those come from a cell's graph
// neighbors, and the store is R2. R1 calibrates on the actor only.

import { validateProposal } from "./schema.js";
import { templateIssues } from "./template.js";
import { screenFindings, attenuateConfidence } from "./firewall.js";
import { buildCell } from "./build.js";
import { effectiveConfidence } from "./scores.js";
import { neighborMass } from "./mass.js";
import { AmbiguousHandleError, contentKey, SqliteStore } from "./store.js";
import { embeddingForCell } from "./semantic.js";
import type { AdmissionResult, Store, ValidationIssue, WriteProposal } from "./types.js";

export interface AdmitContext {
  calibrationFactor?: number; // 0.5..1 from R1 calibration; 1 = neutral
  key?: string;
  now?: string;
  store?: Store; // when present, R2 runs dedup, supersede, and real masses
  /** Opt-in agent-integrity contract for interactive LLM writes. */
  integrityGate?: boolean;
}

export function admit(
  proposal: WriteProposal,
  ctx: AdmitContext = {},
): AdmissionResult {
  // In integrity mode, inspect the raw envelope before normalization so an
  // explicit null is distinguishable from an omitted primitive. Null means
  // "not applicable" for optional fields and is removed before v5 validation.
  const filled = templateIssues(proposal, {
    requireComplete: ctx.integrityGate === true,
    requireEdge: ctx.integrityGate === true,
  });
  if (filled.length > 0) {
    return { accepted: false, issues: filled, warnings: [], attenuations: [] };
  }
  if (ctx.integrityGate) proposal = normalizeExplicitNulls(proposal);

  const validation = validateProposal(proposal);
  if (!validation.ok) {
    return { accepted: false, issues: validation.issues, warnings: [], attenuations: [] };
  }

  // Credential and personal-data findings flag, never block: this is a local
  // single-user store, and a note ABOUT a key is legitimate memory. Detected
  // secrets force sensitivity: secret; personal data in a public write
  // downgrades it to private. Both are reported as warnings.
  const screen = screenFindings(proposal);
  const screenWarnings: string[] = [];
  if (screen.secrets.length > 0) {
    if (proposal.sensitivity !== "secret") {
      proposal = { ...proposal, sensitivity: "secret" };
      for (const f of screen.secrets) {
        screenWarnings.push(`${f.message} in ${f.path}; cell marked sensitivity: secret`);
      }
    }
  } else if (screen.publicData.length > 0) {
    proposal = { ...proposal, sensitivity: "private" };
    for (const f of screen.publicData) {
      screenWarnings.push(`${f.message} (${f.path}); sensitivity downgraded to private`);
    }
  }

  // Fill-or-reject: any field still equal to its template description was never
  // filled. Reject; the Stop hook holds the turn until the template is complete.
  const factor = ctx.calibrationFactor ?? 1;
  if (!Number.isFinite(factor) || factor < 0.5 || factor > 1) {
    return {
      accepted: false,
      issues: [{ path: "calibrationFactor", message: "calibrationFactor must be in [0.5, 1]" }],
      warnings: [],
      attenuations: [],
    };
  }

  const att = attenuateConfidence(proposal);

  const cell = buildCell(
    { ...proposal, confidence: att.confidence },
    { key: ctx.key, now: ctx.now },
  );

  cell.scores.actorCalibration = factor;
  cell.scores.effective = effectiveConfidence({
    stated: att.confidence,
    calibration: factor,
    supportMass: 0,
    challengeMass: 0,
  });

  const attenuations = [...att.attenuations];
  if (factor < 1) {
    attenuations.push(
      `calibration x${factor.toFixed(2)} -> effective ${cell.scores.effective.toFixed(2)}`,
    );
  }
  const relWarnings: string[] = [];
  const accepted = (): AdmissionResult => ({
    accepted: true, cell, issues: [],
    warnings: [...screenWarnings, ...att.warnings, ...relWarnings], attenuations,
  });

  // R2: with a store, run the relational layer. Without one, behaves as R1.
  if (ctx.store) {
    const store = ctx.store;

    // Every edge target must resolve to a cell (the new cell counts; its own key
    // is not stored yet at check time). A dangling evidence target is rejected
    // here, not silently dropped, so it cannot leave the trust surface inert.
    const checkRelationsAndDedup = (): AdmissionResult | undefined => {
      const unresolved: ValidationIssue[] = [];
      const resolveTarget = (target: string, path: string) => {
        try { return store.get(target) ?? store.getByHandle(target); }
        catch (error) {
          if (!(error instanceof AmbiguousHandleError)) throw error;
          unresolved.push({ path, message: error.message });
          return undefined;
        }
      };
      cell.edgesOut.forEach((e, i) => {
        const target = e.target === cell.key ? cell : resolveTarget(e.target, `edges[${i}].target`);
        if (target) {
          e.target = target.key;
          if (target.key === cell.key && e.relation === "supersedes") {
            unresolved.push({ path: `edges[${i}].target`, message: "a cell cannot supersede itself" });
          }
          return;
        }
        unresolved.push({
          path: `edges[${i}].target`,
          message: `edge target does not resolve to a cell: ${e.target}`,
        });
      });
      // Bundle memberships resolve like edge targets: a program must be an
      // existing prg cell, a hyperedge must already exist. Dangling memberships
      // reject rather than silently dropping, same contract as edges.
      const watchingPrograms: string[] = [];
      (proposal.programs ?? []).forEach((target, i) => {
        const t = resolveTarget(target, `programs[${i}]`);
        if (!t || t.kind !== "prg") {
          unresolved.push({
            path: `programs[${i}]`,
            message: `program target does not resolve to a prg cell: ${target}`,
          });
          return;
        }
        if (!watchingPrograms.includes(t.key)) watchingPrograms.push(t.key);
      });
      (proposal.hyperedges ?? []).forEach((h, i) => {
        if (!store.getHyperedge(h.id)) {
          unresolved.push({
            path: `hyperedges[${i}].id`,
            message: `hyperedge does not exist: ${h.id}`,
          });
        }
      });
      if (unresolved.length > 0) {
        return { accepted: false, issues: unresolved, warnings: [...screenWarnings, ...att.warnings], attenuations };
      }
      cell.programs = watchingPrograms;

      // A same-text correction can change metadata, scope, or relationships.
      // Honor an explicit active supersession before applying text dedup;
      // replaying an already completed correction can still be a no-op.
      const dup = store.findByContentKey(cell.kind, contentKey(cell.kind, cell.title));
      const supersedesActive = cell.edgesOut.some(edge =>
        edge.relation === "supersedes" && store.get(edge.target)?.status === "active");
      if (dup && dup.body === cell.body && !supersedesActive) {
        return {
          accepted: true,
          cell: dup,
          issues: [],
          warnings: [...screenWarnings, ...att.warnings, "deduplicated: identical active cell exists"],
          attenuations,
        };
      }
      return undefined;
    };

    // Avoid provider work for invalid or duplicate proposals. Recheck inside
    // the transaction because another writer may commit during embedding.
    const early = checkRelationsAndDedup();
    if (early) return early;
    const vector = store instanceof SqliteStore ? embeddingForCell(cell) : undefined;
    const persist = (): AdmissionResult => {
      const rechecked = checkRelationsAndDedup();
      if (rechecked) return rechecked;

      store.put(cell); // store first so the new cell's edges exist for the walks
      const affected = new Set(cell.edgesOut.filter(e => e.weight !== 0).map(e => e.target));

      // Join declared hyperedges: append this cell as a member (next ordinal)
      // unless it already belongs. Resolution above guarantees existence.
      for (const h of proposal.hyperedges ?? []) {
        const bundle = store.getHyperedge(h.id)!;
        if (bundle.members.some((m) => m.key === cell.key)) continue;
        const ordinal = bundle.members.reduce((max, m) => Math.max(max, m.ordinal), -1) + 1;
        bundle.members.push({
          key: cell.key,
          role: h.role ?? "member",
          ordinal,
          ...(h.weight !== undefined ? { weight: h.weight } : {}),
        });
        store.putHyperedge(bundle);
      }

      // Supersede: an explicit supersedes edge demotes its target and extends lineage.
      // All targets are already canonical. Refresh the retired source's former
      // evidential targets too: its inactive evidence no longer contributes mass.
      for (const e of cell.edgesOut) {
        if (e.relation !== "supersedes") continue;
        const t = store.get(e.target);
        if (!t) continue;
        if (t.status === "active") {
          for (const prior of t.edgesOut) if (prior.weight !== 0) affected.add(prior.target);
          t.status = "superseded";
          store.put(t);
          if (!cell.lineage.includes(t.key)) cell.lineage.unshift(t.key);
        }
      }

      // depends_on is inert in the score walks by design, but a dependency that is
      // no longer active means this cell rests on a retracted foundation. Non-blocking
      // warning: the write still stands, the caller is told what it leaned on.
      for (const e of cell.edgesOut) {
        if (e.relation !== "depends_on") continue;
        const t = store.get(e.target);
        if (t && t.status !== "active") {
          relWarnings.push(`depends_on target is ${t.status}: ${t.key}`);
        }
      }

      // Snapshot the affected scores before writing them so edge order cannot
      // change the result. The operator remains responsible for deeper cascades.
      affected.add(cell.key);
      const updates = [...affected].flatMap(key => {
        const t = key === cell.key ? cell : store.get(key);
        if (!t) return [];
        const m = neighborMass(store, t.key);
        t.scores.effective = effectiveConfidence({
          stated: t.scores.conf,
          calibration: t.scores.actorCalibration,
          supportMass: m.supportMass,
          challengeMass: m.challengeMass,
        });
        return [t];
      });
      for (const updated of updates) store.put(updated);
      if (vector) store.putSemanticVector(vector);
      return accepted();
    };
    return store.atomic ? store.atomic(persist) : persist();
  }

  return accepted();
}

function normalizeExplicitNulls(proposal: WriteProposal): WriteProposal {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(proposal as unknown as Record<string, unknown>)) {
    if (value !== null) normalized[key] = value;
  }
  return normalized as unknown as WriteProposal;
}
