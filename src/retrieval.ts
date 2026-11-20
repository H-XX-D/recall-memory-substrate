// Shared FTS phrase layer and fusion scoring for retrieval.
// FTS phrase building used by store.ts and compile.ts; fusion re-ranking
// implemented here for Task 8.
import type { Cell, Kind, SearchHit, Store } from "./types.js";

// Closed-class glue words that carry no retrieval intent. Code-collision tokens
// (out, up, re, ...) are deliberately excluded so symbol search keeps working.
const STOP_TERMS = new Set([
  "a", "an", "the", "to", "into", "onto", "in", "on", "of", "for", "with",
  "without", "from", "and", "or", "nor", "not", "no", "is", "are", "was",
  "were", "be", "been", "being", "am", "as", "at", "by", "it", "its", "this",
  "that", "these", "those", "then", "than", "so", "but", "if", "else", "via",
  "vs", "we", "you", "he", "she", "they", "them", "us", "him", "her", "our",
  "your", "my", "me", "do", "does", "did", "done", "have", "has", "had",
  "having", "can", "could", "should", "would", "will", "shall", "may", "might",
  "must", "about", "above", "below", "over", "under", "between", "during",
  "through", "after", "before", "while", "when", "where", "how", "what",
  "which", "who", "whom", "whose", "why", "all", "any", "each", "both",
  "some", "such", "also", "too", "very",
]);

// Procedural filler can help a human-facing lexical search, but it is not a
// safe routing anchor for an automatically injected task packet. Keep it out
// of compile queries so vague prompts fail loudly instead of matching old
// cells that merely mention testing, review, or command output.
const CONTEXT_ROUTING_NOISE = new Set([
  "again", "best", "better", "check", "checking", "fix", "fixed", "fuck", "fucking",
  "getting", "good", "great", "improve", "improved", "like", "look", "looks",
  "make", "need", "out", "please", "review", "run", "seems", "test", "testing", "want",
  "tests", "thing", "things", "thru", "ton", "try", "trying", "use", "used",
  "using", "wrong",
]);

function tokenizeTerms(query: string, excluded: ReadonlySet<string>, limit = 8): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of query.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}_:-]+/gu)) {
    if (
      raw.length <= 1
      || excluded.has(raw)
      || !/[\p{L}\p{N}]/u.test(raw)
      || seen.has(raw)
    ) {
      continue;
    }
    seen.add(raw);
    terms.push(raw);
    if (terms.length === limit) break;
  }
  return terms;
}

/** Canonical Unicode query tokenizer shared by every lexical read surface. */
export function searchTerms(query: string): string[] {
  return tokenizeTerms(query, STOP_TERMS);
}

/** Concrete routing anchors for compiled context; plain search stays broad. */
export function contextSearchTerms(query: string): string[] {
  // Remove the tool name only in an operating instruction. In "improve
  // Recall" or "Recall retrieval" it is the subject, not procedural filler.
  const intent = query.normalize("NFKC")
    .replace(/\b(?:using|with|via)\s+recall\b|\buse\s+recall(?:\s+to)?\b/giu, " ")
    .replace(/\b\d+\s*\/\s*\d+\b/gu, " ");
  return tokenizeTerms(intent, new Set([...STOP_TERMS, ...CONTEXT_ROUTING_NOISE]));
}

/** Precision gate for task packets before lexical hits can seed graph walks. */
export function contextMinimumShouldMatch(termCount: number): number {
  if (termCount <= 0) return 0;
  if (termCount === 1) return 1;
  if (termCount <= 5) return 2;
  return 3;
}

/** Literal identifiers must not disappear into an otherwise related topic. */
export function contextAnchorTerms(query: string): string[] {
  // Scan beyond the lexical ranking window: a late instance name still scopes
  // the question. Multiple names are alternatives so comparisons can retrieve
  // separate records for each instance.
  const normalized = query.normalize("NFKC").toLowerCase();
  const identifiers = tokenizeTerms(normalized, STOP_TERMS, Infinity).filter(term => {
    if (term.length >= 4 && /\p{L}/u.test(term) && /\p{N}/u.test(term)) return true;
    return /\b[\w]+-(?:sym|ref):|::/iu.test(term);
  });
  // A number can be a threshold, count, or year. Require an explicit identity
  // cue before treating bare numbers as mandatory, including short issue IDs
  // and comparison lists. Source filenames are read before dot tokenization.
  for (const match of normalized.matchAll(/\b(?:qplib|instances?|issues?|prs?|pull\s+requests?|tickets?|certificates?|cases?)\s*(?:(?:no\.?|number|for)\s+)?#?(\d+(?:\s*(?:,|and|or|vs\.?|versus)\s*#?\d+)*)\b/gu)) {
    identifiers.push(...match[1]!.match(/\d+/gu)!);
  }
  for (const match of normalized.matchAll(/(?:^|\s)#(\d+)\b/gu)) identifiers.push(match[1]!);
  for (const match of normalized.matchAll(/\b[\w-]+\.(?:tsx?|jsx?|py|rs|go|cpp|cc|h|java|swift)\b/gu)) identifiers.push(match[0]);
  return normalizeIdentifierAnchors(identifiers);
}

/** Preserve each literal, including filename dots; never turn it into an OR of words. */
export function normalizeIdentifierAnchors(anchors: readonly string[]): string[] {
  return [...new Set(anchors.map(term => term.normalize("NFKC").toLowerCase().trim())
    .filter(term => /[\p{L}\p{N}]/u.test(term)))].slice(0, 32);
}

/** Final literal gate shared by FTS (which stems) and LIKE (which uses substrings). */
export function matchesIdentifierAnchors(fields: readonly string[], anchors: readonly string[]): boolean {
  const normalized = fields.map(field => field.normalize("NFKC").toLowerCase());
  return anchors.some(anchor => {
    const literal = anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, "u");
    return normalized.some(field => pattern.test(field));
  });
}

/** Explicit identity, not a coincidental body mention or a partial name. */
export function matchesQuerySubject(entities: readonly string[], terms: readonly string[]): boolean {
  return entities.some(entity => {
    let name = entity.normalize("NFKC").toLowerCase().trim()
      .replace(/(?:\s+|@)v?\d+(?:\.\d+)*(?:-[a-z0-9.]+)?$/, "");
    // Repository identities retain their repo name when the owner is omitted
    // from a natural-language question. Restrict this to owner/repo syntax;
    // arbitrary URLs and filesystem paths are not identity aliases.
    if (/^[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+(?:#\d+)?$/u.test(name)) {
      name = name.slice(name.indexOf("/") + 1).replace(/#\d+$/, "");
    }
    if (terms.includes(name) || terms.some(term => name.startsWith(`${term}-`))) return true;
    const words = searchTerms(name);
    return words.length > 1 && words.every(word => terms.includes(word));
  });
}

/**
 * Builds a FTS5 MATCH expression from an array of terms. Each term becomes a
 * double-quoted phrase so that FTS5 operator syntax is neutralized and
 * punctuated symbols like `py-sym:foo_bar` tokenize into adjacent-token
 * phrases, preserving exact-match semantics.
 *
 * Terms that contain no Unicode letter or digit (e.g. `---`, `!!!`) are
 * dropped because they cannot match any tokenized FTS5 content.
 *
 * Returns null when no usable terms remain (empty list or all punctuation).
 */
export function buildFtsMatchQuery(terms: string[]): string | null {
  const seen = new Set<string>();
  const phrases: string[] = [];
  for (const term of terms) {
    if (!/[\p{L}\p{N}]/u.test(term)) continue;
    const normalized = term.normalize("NFKC").toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    phrases.push(`"${normalized.replaceAll('"', '""')}"`);
  }
  return phrases.length > 0 ? phrases.join(" OR ") : null;
}

// ---------------------------------------------------------------------------
// Fusion re-ranking (Task 8)
// ---------------------------------------------------------------------------

/**
 * A lexical search candidate ready for fusion scoring. bm25 is the lexical
 * relevance score as produced by store.search(): non-negative, larger = better.
 * This matches the FTS5 path which computes Math.max(0, -row.rank) and the LIKE
 * fallback which returns a positive CASE-WHEN sum. degree is the combined in+out
 * edge count for the cell in the graph.
 */
export interface MalLexicalCandidate {
  cell: Cell;
  bm25: number;
  degree: number;
}

/**
 * A fused, re-ranked search result. Extends the shared SearchHit from types.ts
 * with an optional effectiveConfidence read directly from the cell and a
 * challenged flag set when effective confidence has collapsed below half the
 * stated anchor.
 */
export type RankedHit = SearchHit & {
  effectiveConfidence?: number;
  challenged?: boolean;
  selection?: "recent_subject";
};

// Per-kind multipliers on the normalized lexical term for the task-compilation
// profile. Auto-extracted ref stubs echo their symbol token through title and
// tags, inflating bm25 length-normalization up to 4x over the decisions a
// packet exists to surface. The 0.15 factor puts a saturated stub below the
// weakest relevant semantic cell with margin while keeping refs retrievable
// when nothing else matches. Plain search stays neutral (no factor applied).
// Old model-A used kind "artifact"; MAL kind equivalent is "ref".
export const TASK_CONTEXT_KIND_FACTOR: Readonly<Partial<Record<Kind, number>>> = {
  ref: 0.15,
};

const GRAPH_WEIGHT = 0.25;
const CONFIDENCE_WEIGHT = 0.15;
const RECENCY_WEIGHT = 0.1;
const RECENCY_HALF_LIFE_DAYS = 30;

/**
 * Fuse and re-rank lexical candidates using graph-degree, effective-confidence,
 * and recency priors. Pure: reads only from candidates, limit, now, and options.
 * No store access.
 *
 * Scoring formula per candidate:
 *   score = lexical + degreePrior + effectivePrior + recencyPrior
 *
 * where:
 *   lexical        = (c.bm25 / bestBm25) * (kindLexicalFactor[kind] ?? 1)
 *   degreePrior    = 0.25 * log1p(degree) / log1p(maxDegreeInBatch)
 *   effectivePrior = 0.15 * cell.scores.effective
 *   recencyPrior   = 0.1 * exp(-ageDays / 30)
 */
export function fuseCandidates(
  candidates: MalLexicalCandidate[],
  limit: number,
  now: Date,
  options?: { kindLexicalFactor?: Readonly<Partial<Record<Kind, number>>>; taskQuery?: string }
): RankedHit[] {
  if (candidates.length === 0) return [];

  // Fix 1: bm25 is already non-negative, larger = better (store.search() convention).
  // Do not negate: just find the max and normalize directly.
  const bestBm25 = candidates.reduce((m, c) => Math.max(m, c.bm25), 0);

  const maxDegree = candidates.reduce((m, c) => Math.max(m, c.degree), 0);

  const kindFactor = options?.kindLexicalFactor;
  const explicitSymbol = options?.taskQuery !== undefined
    && /\b[\w]+-(?:sym|ref):|::|\b[\w-]+\.(?:tsx?|jsx?|py|rs|go|cpp|cc|h|java|swift)\b/i.test(options.taskQuery);

  const scored = candidates.map((c) => {
    const normalizedLexical = bestBm25 > 0 ? c.bm25 / bestBm25 : 0;
    // Legacy code imports were often typed as observations, not references.
    // Detect their explicit code/symbol facets so incidental identifiers do
    // not dominate ordinary tasks. An explicit symbol/file lookup opts out.
    const codeSymbol = options?.taskQuery !== undefined && !explicitSymbol
      && c.cell.tags.topics.includes("code")
      && c.cell.tags.entities.some(entity => /^[\w]+-sym:/.test(entity));
    // A checked source reference can carry a substantive correction or policy.
    // Its kind alone is not evidence that it is an imported symbol stub.
    const groundedReference = kindFactor === TASK_CONTEXT_KIND_FACTOR
      && options?.taskQuery !== undefined && c.cell.kind === "ref"
      && c.cell.sourceRefs.length > 0 && c.cell.provenance.verification !== "unverified";
    const factor = Math.min(groundedReference ? 1 : kindFactor?.[c.cell.kind] ?? 1, codeSymbol ? 0.15 : 1);
    const lexical = normalizedLexical * factor;

    const degreePrior =
      maxDegree > 0
        ? GRAPH_WEIGHT * Math.log1p(c.degree) / Math.log1p(maxDegree)
        : 0;

    const effectivePrior = CONFIDENCE_WEIGHT * c.cell.scores.effective;

    // Fix 2: guard against unparseable updatedAt (NaN from Date.parse).
    // Fall back to now so a cell with a bad timestamp gets recencyPrior ~= 0.1
    // (age 0 days) rather than a NaN score that poisons the entire candidate.
    const t = Date.parse(c.cell.updatedAt);
    const ms = Number.isNaN(t) ? now.getTime() : t;
    const ageDays = Math.max(0, (now.getTime() - ms) / 86_400_000);
    const recencyPrior = RECENCY_WEIGHT * Math.exp(-ageDays / RECENCY_HALF_LIFE_DAYS);

    const score = lexical + degreePrior + effectivePrior + recencyPrior;
    const challenged = c.cell.scores.effective < c.cell.scores.conf * 0.5;

    return { c, score, challenged };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Date.parse(b.c.cell.updatedAt) - Date.parse(a.c.cell.updatedAt) ||
      a.c.cell.key.localeCompare(b.c.cell.key)
  );

  return scored.slice(0, limit).map(({ c, score, challenged }): RankedHit => ({
    cell: c.cell,
    score,
    backend: "fused",
    effectiveConfidence: c.cell.scores.effective,
    challenged,
  }));
}

// ---------------------------------------------------------------------------
// Degree batching (Task 9)
// ---------------------------------------------------------------------------

/**
 * Compute the total in+out edge degree for each key. Returns a Map where each
 * key is paired with its degree: the count of neighbors() links in both
 * directions (store.neighbors already returns both in and out edges combined).
 */
export function degreeMap(store: Store, keys: string[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const key of keys) {
    result.set(key, store.neighbors(key).length);
  }
  return result;
}
