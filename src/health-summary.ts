import type { MemoryHealthReport } from "./analysis.js";

const LIMIT = 8;
function preview(text: string, limit = 160): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** Bound presentation only. Analysis, totals, and derived witnesses stay complete. */
export function summarizeMemoryHealth(report: MemoryHealthReport) {
  const contradictions = report.contradictions.filter(finding => finding.relation === "contradicts");
  const concerns = report.contradictions.filter(finding => finding.relation === "concerns");
  const producers = Object.entries(report.provenance.byProducer).sort((a, b) => b[1] - a[1]);
  return {
    ...report,
    detail: "summary" as const,
    findingCounts: {
      beliefs: report.beliefs.length,
      stale: report.stale.length,
      contradictions: contradictions.length,
      concerns: concerns.length,
      unresolvedEdges: report.dangling.total,
      criticalWarnings: report.criticalWarnings.length,
    },
    omittedFindings: {
      beliefs: Math.max(0, report.beliefs.length - LIMIT),
      stale: Math.max(0, report.stale.length - LIMIT),
      contradictions: Math.max(0, contradictions.length - LIMIT),
      concerns: Math.max(0, concerns.length - LIMIT),
      unresolvedEdges: report.dangling.total - Math.min(LIMIT, report.dangling.worst.length),
      criticalWarnings: Math.max(0, report.criticalWarnings.length - LIMIT),
      producers: Math.max(0, producers.length - LIMIT),
    },
    provenance: { ...report.provenance, byProducer: Object.fromEntries(producers.slice(0, LIMIT)) },
    beliefs: report.beliefs.slice(0, LIMIT).map(finding => ({ ...finding, title: preview(finding.title) })),
    stale: report.stale.slice(0, LIMIT).map(finding => ({ ...finding, title: preview(finding.title) })),
    contradictions: [...contradictions.slice(0, LIMIT), ...concerns.slice(0, LIMIT)].map(finding => ({
      ...finding, sourceTitle: preview(finding.sourceTitle), targetTitle: preview(finding.targetTitle),
    })),
    dangling: { ...report.dangling, worst: report.dangling.worst.slice(0, LIMIT) },
    criticalWarnings: report.criticalWarnings.slice(0, LIMIT).map(warning => ({ ...warning, message: preview(warning.message, 400) })),
    nextActions: report.nextActions.map(action => preview(action, 400)),
  };
}
