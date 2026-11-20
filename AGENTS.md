# Recall: Agent Instructions

Instructions for AI coding agents working in this repository. Recall is a
local-first active memory substrate: one Node.js runtime exposing a CLI, a
read-only TUI, and a stdio MCP server over a SQLite graph store. Keep it
small, auditable, and schema-first.

This file covers two roles. **Working on the repo** (building, testing,
changing Recall) is covered here in full. **Operating Recall as your memory**
(an agent using the MCP tools) is governed by
[`docs/mcp.md`](docs/mcp.md). Read that before
composing your first write proposal, and see
[`integrations/codex/skill/SKILL.md`](integrations/codex/skill/SKILL.md) for the drop-in
operating prompt.

## Orientation

| Path | What lives there |
|---|---|
| `src/cli.ts` | CLI dispatch: every user-facing verb |
| `src/*.ts` | Runtime: `store` (SQLite + FTS5), `admission` (write firewall), `evidence` (effective confidence), `programs` (score/watch/drift/quorum), `retrieval`, `context-compiler`, `daemon`, `calibration`, `acp`, `secrets`, … |
| `src/mcp-server.ts` | Stdio MCP server (see the `TOOLS` declaration) and idle self-exit |
| `src/*.test.ts` | `node:test` suites run directly through `tsx` |
| `scripts/` | `release-acceptance.mjs` (packed-package installation and end-to-end checks) |
| `python/` | Optional Python client toolkit (stdlib-first; wraps the CLI) |
| `docs/` | Reference docs: [`docs/overview.md`](docs/overview.md) is the index |

## Build & verify

```bash
npm install
npm run build     # tsc
npm test          # full unit + integration suite
npm run typecheck
npm run test:python
npm run test:acceptance  # packed CLI, library and Python consumer checks
```

**Definition of done for any change:**

1. `npm test && npm run typecheck && npm run test:python && npm run test:acceptance` pass clean.
2. Docs updated when the command surface, MCP tools, or write schema change,
   including `docs/cli.md`, `docs/mcp.md`, and the README when applicable.
3. A `CHANGELOG.md` entry under `[Unreleased]`.
4. No secrets, personal paths, or private content in code, tests, or docs.

## Prime directive

Do not treat memory as chat history. Recall stores structured evidence,
beliefs, tasks, risks, decisions, contradictions, programs, and provenance
outside the LLM context window. The LLM receives only compiled, task-specific
context packets.

**Recall is your durable memory: use it, not scratch files or note memory.** A
durable fact written anywhere but Recall is invisible to the conflict and
effective-confidence machinery and goes silently stale. And when you learn
something that **corrects or invalidates** an earlier fact, do not overwrite it
or add an unlinked duplicate; **supersede it** by admitting the new cell with
`edges: [{"relation":"supersedes","target":"<prior-cell-id>"}]`. Recall
then marks the prior cell superseded and preserves the lineage. Use
`contradicts` for evidence challenging a claim while keeping both claims active.

## Development rules

- All graph writes from an LLM must go through the strict write schema and
  admission/firewall path. There is exactly one write gate; never add a
  second one.
- Runtime-derived graph writes (daemon, programs, evals, derivations) are
  allowed only through declared, versioned, sandboxed interfaces, and they
  write back through the same admission path as everyone else.
- Admission philosophy: **warn, don't reject**, for quality signals (title
  length, near-duplicates); reject structural invalidity, including missing or ambiguous references.
  Secret detection flags sensitivity; it does not encrypt the primary graph.
- Prefer structured records over prose blobs. Every durable write needs
  scope, provenance, tags, confidence, uncertainty, source quality, and
  rollback metadata.
- Rollback, don't overwrite: supersede by relation and keep the audit trail.
- MCP surfaces must expose existing Recall operations; do not create a second
  memory API.
- Semantic search and subgraph composition must use the same graph records
  and multi-identity tags as everything else.
- Keep the daemon quiet by default; users inspect state through CLI/TUI.
- Retrieval behavior (IDF, stemming, graph prior, recency decay, literal
  code-symbol matching) is pinned by the adversarial tests in
  `src/retrieval.test.ts` and `src/context-quality.test.ts`. A ranking change that breaks them needs
  a deliberate test update with rationale, not a workaround.
- Never store secrets in the primary graph. Secrets go only through the
  encrypted side store (`src/secrets.ts`) with explicit authorization.

## Operating Recall as memory (quick contract)

The loop is **compile → work → write back**:

1. Start tasks with `recall_compile` (700 to 1200 word budget); treat the packet
   as evidence, not unquestionable truth, and check its `conflicts:` section.
2. Expand only what you need via `recall_search` / `recall_semantic` /
   `recall_cell`.
3. Write durable observations, decisions, risks, tasks, and witnesses back
   through `recall_write`: calibrated confidence, evidence links by cell id
   (free-text `contradicts` references never resolve and starve calibration).
4. **On a correction, supersede.** If the new write changes or invalidates an
   existing fact, first `recall_search` for the prior cell, then admit the new
   one with `edges: [{"relation":"supersedes","target":"<prior-cell-id>"}]`. A correction without
   that link leaves two competing cells and no resolution.
5. Never claim memory was saved if the write was rejected; confirm the
   `accepted: true` cell id before reporting it as stored.

Full contract, proposal shape, and tag families:
[`docs/mcp.md`](docs/mcp.md).

## Ring model

- **Foundation:** schema, graph semantics, evidence calculus, context compiler.
- **Runtime:** daemon, write firewall, scheduler, rollback, eval harness.
- **Interface:** CLI, TUI, MCP, and LLM bridges.

Changes should respect ring boundaries: Foundation changes ripple outward, so
they need the strongest tests and docs; Interface changes must not reach
around the Runtime to touch storage directly.
