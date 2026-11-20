// Actor calibration producer: the read side of R1 calibration. calibration.ts is
// the pure Brier math; this module derives the ActorOutcome history it scores by
// asking the store what later happened to an actor's past writes. The effective
// formula already consumes actorCalibration (admission/operator); this is the
// missing producer that turns a writer's track record into the factor it feeds.
import { calibrationFactor } from "./calibration.js";
import type { ActorOutcome, Store } from "./types.js";

// Calibration needs resolved outcomes. Silence, ordinary graph pressure and
// a newer version of a changing fact do not establish truth or falsity. Only
// active ver cells marked checked/tested/external can supply an outcome, through
// supports or contradicts. Disputed and self-referential outcomes remain unknown.
export function actorOutcomes(
  store: Store,
  actorId: string,
  opts: { excludeKey?: string } = {},
): ActorOutcome[] {
  const judgments = new Map<string, { confidence: number; supports: boolean; contradicts: boolean }>();
  const witnesses = store.activeByKind?.("ver") ?? store.active().filter(cell => cell.kind === "ver");
  for (const witness of witnesses) {
    if (witness.provenance.verification === "unverified") continue;
    for (const edge of witness.edgesOut) {
      if (edge.relation !== "supports" && edge.relation !== "contradicts") continue;
      if (edge.target === witness.key || edge.target === opts.excludeKey) continue;
      const cell = store.get(edge.target);
      if (!cell || cell.status === "annexed" || cell.provenance.producedBy !== actorId) continue;
      const judgment = judgments.get(cell.key) ?? { confidence: cell.scores.conf, supports: false, contradicts: false };
      judgment[edge.relation] = true;
      judgments.set(cell.key, judgment);
    }
  }
  return [...judgments.values()].filter(judgment => judgment.supports !== judgment.contradicts)
    .map(judgment => ({ confidence: judgment.confidence, contradicted: judgment.contradicts }));
}

// The actor's standing calibration factor in [0.5, 1]. Neutral (1) until the
// actor has at least 3 resolved outcomes (calibrationFactor's own floor for
// "too little history to judge"). Pass excludeKey for the cell being written so
// a write never calibrates against itself.
export function actorCalibrationFactor(
  store: Store,
  actorId: string,
  opts: { excludeKey?: string } = {},
): number {
  return calibrationFactor(actorOutcomes(store, actorId, opts));
}
