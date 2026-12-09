# Recall

**Local, push-based memory for AI coding agents.** Recall keeps an agent's decisions, observations, beliefs, tasks and risks in a typed graph on your machine, and delivers the relevant part of that graph into every turn through hooks, without the agent having to ask. It also checks, before a turn can end, that the agent read what was flagged and wrote back what it learned.

[![npm](https://img.shields.io/npm/v/recall-memory-substrate)](https://www.npmjs.com/package/recall-memory-substrate)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
![node](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen)

## What it does

- **Primes every prompt.** Before the model sees a prompt, a hook ranks the graph against it and injects a short index of relevant memory: IDs, titles, and flags for anything superseded, contradicted, or stale.
- **Compiles task context.** `recall compile "<task>"` returns a word-budgeted packet: relevant memory, live beliefs, conflicts, dependencies, risks, open tasks, and an index of what each handle is, so the agent expands only what it needs.
- **Gates every write.** One admission gate validates the schema, deduplicates, rejects dangling references, caps confidence that outruns its evidence, and answers with guidance (cells to link, a better kind, what evidence would lift the cap).
- **Holds the turn open.** A stop hook can refuse to end a turn until flagged cells were read, their downstream impact was traced with `recall impact`, and the agent either wrote back an outcome or declared that there was none.
- **Maintains itself between turns.** Decay, confidence recomputation, standing programs (watch, drift, trend, quorum and others), health checks and evals run as deterministic code, with no model call.
- **Runs locally.** One SQLite file per graph. No server, no cloud account, no API key. Portable JSON archives and importers for mem0, Zep and Claude Code auto-memory.

## How it works

```
 prompt ──► prompt hook ──► ranked mini-index + flags ──► model works
                                                            │
                                     recall_write / admit ◄─┘
                                            │
                                     admission gate (validate, dedupe,
                                     attenuate, link, transact)
                                            │
                                     typed cell graph (SQLite)
                                            │
                operator between turns: decay, effective confidence,
                standing programs, witnesses, health
                                            │
 turn end ◄── stop hook: were flagged cells read, impact traced,
              outcome written (or an explicit no-write)?
```

**Cells.** Memory is a graph of ten cell kinds: decision, observation, belief, task, objective, risk, reference, verification, hypothesis and standing program. Each cell has a stable ID, a short handle, provenance (who wrote it, how it was verified), tags, a sensitivity level, and scores.

**Edges and scores.** Cells connect through six signed relations, including `supports`, `contradicts`, `depends_on` and `supersedes`. A cell's entry confidence never changes after admission. Its *effective* confidence is recomputed from the graph: active support raises it, contradiction and concern lower it, weighted by how trustworthy each neighbor is. Currency decays with age at a rate set by the cell's stability class. Superseding a cell keeps its history and marks it so readers see the replacement.

**The gate.** Every write goes through `admit`. The cell, its edges, supersessions, full-text and vector indexes and the affected confidence scores commit in one SQLite transaction, or not at all. Credential-shaped text is accepted but marked `secret`, and a public write carrying personal data is downgraded to private. Writer calibration only moves once a writer has three outcomes resolved by explicit verification cells.

**Reading.** Compile combines FTS5/BM25 lexical search, optional embeddings, authored subject tags, graph degree, effective confidence and recency. It strips procedural filler from the task, requires concrete term matches, keeps named identifiers and filenames as hard constraints, and returns an explicit empty result when nothing concrete remains, rather than padding with loosely related memory.

**Graphs and routing.** Each project gets its own graph under `~/.recall/db/`, with a home graph for everything else. The CLI and MCP server route by working directory; MCP calls can name a graph explicitly, and `*` is a read-only union across graphs. Writes to an unknown graph fail instead of falling back somewhere else.

**Impact tracing.** `recall impact <cell>` follows dependency and evidence edges from a cell, bounded by depth and size, and reports what depends on it. When a flagged cell trips in the prompt hook, the stop hook requires a targeted impact read on that cell before the turn can close.

## What sets it apart

**Push, not pull.** Most memory layers expose `search()` and `add()` and work only when the application remembers to call them. Recall attaches to the agent harness instead: memory arrives with each prompt, and turn-end gates check that it was used and updated. The usual failures (the agent didn't think to ask, the turn ended without writing back, a stale fact was never reconciled) are handled by the harness rather than left to the model.

**One model, no extraction pipeline.** The model already doing the work writes its own memory through the gate. There is no second extractor model deciding what to keep, no hosted memory service, and no extra metered model calls. Everything between turns is deterministic code.

**Structure is checked at write time.** Facts enter as typed cells with confidence and provenance, not free text to be cleaned up later. A belief that has since been contradicted or superseded is visibly flagged, so it does not rank as well as the correction that replaced it.

**Scores come from the graph.** Effective confidence is derived by walking edges, not stored alongside the edges, so a score cannot drift away from the evidence that produced it.

**Honest misses.** A vague query returns nothing instead of a confident-looking slice. Health reports, unresolved references and ambiguous handles are surfaced for inspection, and Recall does not guess which record was meant.

**Memory that travels with the repo.** Run `recall git init` once in a repository and its project memory is stored in a hidden git ref, pushed with every `git push`, and merged into each teammate's graph at session start. Context written while working on a change reaches the next person who touches that code, without a shared server. Secrets and personal data stay on the machine that wrote them. [Details](docs/cli.md#team-memory-through-git).

## Install

```sh
npm install -g recall-memory-substrate
```

Requires Node.js 22.13 or newer (Recall uses the built-in `node:sqlite`, which Node marks experimental and warns about at startup). Node 22.21+ or 24+ gets full FTS5/BM25 ranking; earlier Node 22 builds fall back to a LIKE scan and report backend `like`. Installs `recall` (CLI), `recall-mcp` (MCP server) and the hook binaries.

## Quick start

```sh
cd ~/code/my-project
recall claude sync --apply          # or: recall codex sync --apply [--write-gate]
recall git init                     # optional: share this repo's memory with your team
```

Claude sync installs five hook events (session start, prompt, prompt expansion, tool result, stop) plus MCP registration. Codex sync installs the Recall skill, a `/recall` prompt, MCP registration, an AGENTS.md directive and four hook events under `$CODEX_HOME`; review and trust the hooks with `/hooks` afterward. Sync previews by default and backs up every file it changes.

Every session in a project, including git worktree sessions, shares that project's one graph, and teammates share it through the repository. [Projects, worktrees and team memory](docs/projects.md) covers setup.

You can drive the gate by hand to see what an agent sees:

```sh
echo '{ "kind": "dec",
        "title": "Use SQLite WAL mode for the event store",
        "body": "Single writer, concurrent readers.",
        "confidence": 0.9,
        "topics": ["storage"] }' > decision.json
recall admit --json decision.json
```

```json
{
  "accepted": true,
  "attenuations": ["confidence 0.90 -> 0.70"],
  "guidance": {
    "evidenceHint": "confidence was capped at 0.7; supply verification (checked, tested, external), sourceRefs, or a weighted supports edge to keep higher confidence"
  }
}
```

Then read it back the way an agent would:

```sh
recall compile "how should the event store handle concurrent reads?"
recall impact dec_4b23              # use the handle admit returned
```

[docs/overview.md](docs/overview.md) walks the full loop.

## Recall and RAG

Recall is agent working memory, not a document store. Its cells come from decisions made, observations checked and tasks opened and closed. It pairs well with RAG: compile a packet, take its topics and entities into your retrieval query, and a large corpus narrows to what the current work is about.

## Surfaces

- **CLI:** writes, compile, search, impact, graph structures, standing programs, evals, health, repair, import and export, assistant sync. [Reference](docs/cli.md)
- **MCP:** 21 tools over stdio, including compile, search, semantic search, gated writes, graph discovery and routing, programs and health. [Reference](docs/mcp.md)
- **Hooks:** session directive, per-prompt primer, tool-result receipts, stop-gate obligations, and an optional fail-closed write gate, for Claude Code and Codex. [Integrations](docs/integrations.md)
- **Library:** the same engine as TypeScript imports from `src/`.
- **Archives and importers:** dry run first, idempotent on re-import. [Import and export](docs/import-export.md)

Stores are plain SQLite files, and archives contain every cell's full text. Keep both out of version control, and store pointers to secrets rather than the secrets themselves.

## Development

```sh
npm test                 # unit and portable-hook tests
npm run typecheck
npm run test:python      # python helper tests
npm run test:acceptance  # packs, installs into a clean project, exercises the installed artifact
npm run release:check    # all of the above plus a packaging dry run
```

## License

Apache-2.0
