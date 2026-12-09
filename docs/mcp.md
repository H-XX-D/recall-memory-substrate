# Recall MCP server

`recall-mcp` is a Model Context Protocol server for the Recall memory
substrate. It speaks JSON-RPC 2.0 over newline-delimited stdio (no MCP SDK
dependency): each line of stdin is one JSON-RPC request, each response is
written to stdout as one JSON line. It exposes 21 tools that read and write a
Recall SQLite store: status and storage statistics, lexical and semantic
search, context compilation, single-cell and
reference lookups, curated pages, tag-composed subgraph queries, numeric
delta series, durable
writes, hyperedges, DAG overlay analysis, standing programs, the model-free
eval suite, and a memory health report.

## Starting the server

`recall-mcp` resolves its database in this order: the `--db <path>` flag,
then `--project <slug>` (resolved through the project registry; an unknown
slug is a startup error), then the `RECALL_DB` environment variable, then the
deepest registered project whose root contains the server process's current
working directory, and finally the home local store at
`~/.recall/db/home.sqlite3` (relocated by `RECALL_HOME`). The server opens that
database as the default route and keeps it open for the life of the process.
When stdin closes, it closes its opened databases and lets pending stdout
writes drain before exiting, so the final responses remain complete JSON lines.

Every store tool accepts optional `graph`: a registered graph selector,
`"home"` for global memory, `"@default"` for the startup route, or `"*"` for a
read-only union of existing home/project graphs. Omission preserves the startup
route. `project` retains its metadata/filter meaning; it does not select a
physical database. A selected project's writes carry that project's scope.
Unknown selectors, path strings and registered-but-missing databases fail
without falling back or creating an empty database. Qualified references must
agree with a selected local graph; matching IDs in another graph cannot resolve
through it. Reads through the union return qualified identities.

Call `recall_graphs` to discover selectors. `cwd` recommends the deepest
registered ancestor (for a git linked worktree, of the same place in its main
working tree); `query` filters graph names, project names, roots and
descriptions. `limit` defaults to 30 (1–100), `offset` defaults to zero, and
`inventory.nextOffset` supports paging. Missing databases are reported without
being opened. Registry additions are visible to an existing connection.

```json
{"cwd":"/path/to/project","limit":1}
```

Use the returned `recommended.graph` on subsequent calls, for example:

```json
{"task":"verify the transaction fix","graph":"my-project","words":900}
```

Writes return a `routing` receipt with the actual graph and database path;
status includes routing and compile reports `scope` within its word budget.
All routed responses also expose `_meta["recall/routing"]` for clients. Union
writes, derived health/DAG writes, program execution and evaluation runs are
rejected before dispatch. Storage and program-run history require a specific
local graph. The union's cell expansion does not mutate salience.

The server's initialization instructions explain this workflow. Existing
connections retain their loaded runtime and tool schemas until restarted;
use the routed CLI while an older connection lacks `graph`.

Point an MCP client at the `recall-mcp` binary. Example client configuration:

```json
{
  "mcpServers": {
    "recall": {
      "command": "recall-mcp",
      "env": {
        "RECALL_DB": "/path/to/recall-home/db/project.sqlite3"
      }
    }
  }
}
```

Omit the `env` block to let the server select the registered project containing
the MCP process working directory, falling back to home when none matches. Pass
flags through the client's `args` array (for example
`"args": ["--project", "my-project"]`) to pin a project by slug, or set
`RECALL_DB` to pin an exact database path.

The server answers three JSON-RPC methods: `initialize` (protocol version and
server info), `tools/list` (the tool array below), and `tools/call` (invoke a
tool by name with an `arguments` object). A request with no `id` is treated as
a notification and receives no response.

## Conventions

Every tool call returns its result as a JSON string inside the standard MCP
`content` array (`{ "content": [{ "type": "text", "text": "<json>" }] }`). The
inner JSON is what each tool section below documents as "returns."

Most unknown or unresolved identifiers do not raise a protocol-level error;
they come back as an ordinary JSON payload with an `error` field, for example
`{"error": "unknown page: bogus"}`, `{"error": "unknown dag overlay: xyz"}`,
or `{"error": "unknown program: <key>"}`. Two lookups are stricter and answer
on the JSON-RPC envelope instead: `recall_cell` on an unknown or ambiguous
id, and `recall_hyperedge_add` on a member that does not resolve. Beyond
those, a JSON-RPC error (the `error` field on the envelope, not inside the
result text) means a malformed request: a missing `name` param, a missing
method, or an unknown tool name.

Several tools accept a `derive: true` flag. Deriving computes a deterministic
key from the operation's inputs (a `drv_<kind>_<hash>` cell key) and admits a
witness cell pinned to that key. Running the same derivation again is a no-op:
the response reports `duplicateOf` (or, for `recall_dag_analyze`, a
`duplicates` count) instead of writing a second cell. This makes repeated
`derive: true` calls safe to retry.

## Reading

### recall_status

Returns graph counts and the active lexical backend.

Parameters: none.

Returns: `{ cells, activeCells, edges, indexedCells, lexicalBackend }`, where
`lexicalBackend` is one of `fts5-bm25`, `like`, `federated`, `cosine`, `fused`.

### recall_storage

Returns storage stats: database path and size on disk, per-table row counts,
and cell size statistics.

Parameters: none.

Returns:

```json
{
  "databasePath": "/path/to/store.sqlite3",
  "databaseBytes": 1048576,
  "tables": {
    "cells": 120,
    "edges": 340,
    "hyperedges": 4,
    "semanticVectors": 118,
    "dagOverlays": 2,
    "programRuns": 15,
    "evalRuns": 3,
    "operatorRuns": 7
  },
  "averageCellBytes": 812,
  "maximumCell": { "key": "...", "handle": "obs_a1b2", "title": "...", "bytes": 4096 }
}
```

`databaseBytes` includes the `-wal` and `-shm` sidecar files alongside the main
database file, since write-ahead logging can hold a substantial share of live
data in the sidecars.

### recall_search

Lexical search over the store (FTS5/BM25 when available, LIKE fallback
otherwise).

Parameters:
- `query` (string, required)
- `limit` (number, optional, default 10)

Returns: an array of `{ id, kind, title, score }`, where `score` is rounded to
two decimal places.

Example call: `{ "query": "routing decision", "limit": 5 }`

### recall_semantic

Semantic (vector, cosine similarity) search over stored embeddings.

Only active cells with vectors from the query's exact embedding backend and
dimension are eligible. Inactive cells and orphan vectors do not consume result
slots. After switching providers or models, reindex to make older cells eligible;
equal vector dimensions alone do not make different models comparable.
Empty or purely procedural requests return no matches, as do zero query
vectors. Similarity ranks candidates; it does not establish factual support or
guarantee that a substantive question has an answer in memory.

Parameters:
- `query` (string, required)
- `limit` (number, optional, default 10)
- `minScore` (number, optional; hits below this score are excluded)

Returns: an array of `{ key, handle, title, score, backend }`.

Embeddings are computed by a pluggable backend. By default, Recall uses a
deterministic local hash embedding (`hash:v1`, 256 dimensions, no network
call). Setting `RECALL_EMBEDDING_URL` switches to an HTTP embedding backend
(compatible with OpenAI's `{data:[{embedding:[...]}]}` response shape or
Ollama's `{embeddings:[[...]]}` shape); `RECALL_EMBEDDING_MODEL` and
`RECALL_EMBEDDING_API_KEY` configure the model name and bearer token sent to
that endpoint. If the HTTP call fails or returns an unusable payload, indexing
falls back to `hash:v1` for that cell and a warning is written to stderr.
Cells are embedded automatically on admission; a store migrated from an older
version may need its cells re-indexed before semantic search returns hits.
Secret-marked cells always use local hash embeddings and are never sent to the
HTTP embedding provider by admission or reindexing. This does not encrypt the
primary SQLite record; secrets belong in the encrypted side store.

Example call: `{ "query": "why did we pick sqlite", "limit": 5, "minScore": 0.2 }`

### recall_compile

On a project graph, compile is project first. The packet comes from the
project graph alone whenever it selects any relevant cell (per-graph
memory-health and eval-run snapshots do not count). Only when it selects none
does it borrow from the home graph: first the home cells whose `project` tag
names this project, filtered before any retrieval limit, and only if those
have nothing either, the whole home graph. Borrowed lines are labelled
`[graph:home]` and carry `home:<key>` ids (expand them against graph `home`),
and `compiler_state` reports `home_fallback=not_needed`, `project_tagged`,
`whole_home` or `none_found`. Pass `homeFallback: false`, or set
`RECALL_HOME_FALLBACK=0`, to keep the packet to the project graph. CLI
`recall compile` behaves the same on a project route; `--no-home-fallback`
turns it off.

Compiles a budgeted context packet for a task: a ranked, ID-first summary of
relevant memory, active beliefs, conflicts, dependencies, risks, tasks, cell
state, standing programs, translated references, and health signals, trimmed
to fit a word budget. Before ranking, context-only procedural/rating filler is
removed and the remaining canonical query anchors must meet the same
distinct-term coverage gate as CLI compile (one match for a one-anchor task,
two for two to five anchors, three for longer tasks). A prompt with no concrete
anchor returns a loud miss, and nonqualifying cells cannot seed graph
traversal. The name Recall is retained when it is the task subject, while
operating instructions such as `using Recall` are removed. Single-topic
requests prefer matches in handles, titles, tags, and summaries, falling back
to bodies when those fields have no matches. Authored entity tags within the
candidate pool disambiguate a named subject from incidental mentions. Imported code symbols are
discounted for ordinary tasks, with explicit symbol/file lookups preserved.
Checked/tested/external references with source links keep ordinary lexical
weight in task packets. Explicit identifiers, numeric issue/instance cues, and
source filenames constrain seeds before limits: at least one of the named
identifiers must match literally, including identifiers beyond the first eight
ranking terms. Bare quantities and years do not impose that constraint.
The packet reports `identifier_anchors`; graph dependencies may still expand
beyond those identifiers. Primary rows and expansion entries expose
`updated(YYYY-MM-DD)`, the record update date, not a claim-validity date.
Expand the relevant evidence and resolve correction relationships before
answering; lexical coverage alone does not establish relevance or sufficiency.
Health findings inspect the selected and graph-reachable cells directly;
future review/expiry deadlines do not by themselves mark cells stale.

Parameters:
- `task` (string, required): the objective to compile context for
- `words` (number, optional, default 900): the target word budget
- `health` (boolean, optional, default true): include the memory health
  section (belief pressure, contradictions, staleness, next actions)
- `inlineRefs` (boolean, optional, default false): inline resolved reference
  values in the `translated_references` section
- `refParams` (boolean, optional, default false): include a
  `reference_parameters` section with per-reference type and target state
  detail

`objective` is accepted as an alias for `task`. There is no cell-count
parameter: the packet always carries up to the compile default of 10 cells,
so the CLI's `--limit` has no MCP counterpart.

Returns: a plain text rendering of the context packet (not JSON), with one
section per packet field: `objective`, `compiler_state`, `relevant_memory`,
`active_beliefs`, `conflicts`, `dependencies`, `risks`, `tasks`, `cell_state`,
`standing_programs`, `translated_references`, `reference_parameters`,
`stale_or_low_trust`, `suggested_next_actions`, and `expansion_handles`. Each
section lists `- none` when empty; the `active_beliefs`, `conflicts`,
`dependencies`, `risks`, and `tasks` sections append a parenthetical hint
naming what populates them (for example
`- none (populated by contradicts edges)`). The `expansion_handles` section is
a categorized index, one line per cell: category (decisions, beliefs, tasks,
and so on), then the handle, the quoted title, and the full key in brackets,
so nothing has to be expanded blind. The budget counts the entire rendered
text, including headings and bullets. Optional detail and secondary index
entries are trimmed before primary retrieval rows. Conflicts, risks, stale
warnings, inactive dependencies, and standing programs remain protected. If
the audit skeleton and protected routes cannot fit, `compiler_state` reports
the exact `budget_overflow_words` instead of silently undercounting the packet.

Example call: `{ "task": "decide on the storage backend", "words": 600 }`

### recall_cell

Expands one cell by id, id prefix (four or more hex characters, must be
unique), handle, or graph-qualified address.

Parameters:
- `idOrAddress` (string, required; `id` is accepted as an alias)
- `summary` (boolean, optional, default false): omit the cell body
- `neighborLimit` (integer, optional, default 20, maximum 100)
- `neighborOffset` (integer, optional, default 0): page through relationships

Returns the original `id`, `handle`, `kind`, `title`, `body`, `scores`,
`status`, and `edgesOut` fields, plus summary, flags, tags, scope, provenance,
source references, policy, timestamps, lineage, programs and footprint.
`relationships` contains compact neighbor identities, statuses, effective
confidence, direction, relation and weight. Active replacements and challenges
sort first. `neighborhood` reports total links and `nextOffset` (null at the end).
Neighbor bodies are expanded only by another explicit read.

Append `#field.path` to return only `{ id, handle, status, requestedField }`,
where `requestedField` includes the exact value. `#content.summary`,
`#content.title`, and `#content.body` alias the flat content fields. Unknown
fields raise an error. Full `recall://cell/<graph>/<id>` addresses also resolve.
Ambiguous prefixes or handles raise an error. On a federated store, a graph
qualifier is never discarded to try a different graph. Selected MCP graphs and
known CLI project stores enforce the same identity boundary.

Example call: `{ "idOrAddress": "obs_a1b2" }`

Exact field: `{ "idOrAddress": "obs_a1b2#content.summary" }`

### recall_ref

Resolves a cell reference of the form `handle#field.path` (or a bare handle
or key with no path) to its addressed value.

Parameters:
- `reference` (string, required)

Returns, when the target resolves: `{ targetId, handle, path, value, resolved: true }`.
When it does not resolve: `{ targetId, resolved: false }`. `value` is a
truncated preview (strings capped at 180 characters, arrays and objects
capped at 8 entries), not necessarily the full field content.

Example call: `{ "reference": "obs_a1b2#scores.effective" }`

### recall_page

Returns a curated, kind-filtered view over active cells.

Parameters:
- `name` (string, required): one of `index`, `reflections`, `objectives`,
  `workbench`, `witnesses`, `handoffs`, `team-metrics`, `agent-profile`,
  `user-profile`
- `project` (string, optional): restrict to one project
- `topics` (array of strings, optional): every listed topic must be present
  on a cell (AND) for it to be included
- `since` (string, optional): ISO date/time; filters on the cell's last
  update, not its creation time
- `limit` (number, optional)

Returns: `{ name, createdAt, filter, summary, cells }`. The `index` page
returns a summary of active cell counts with an empty `cells` array; every
other page returns matching cells newest-updated first. The kind mapping per
page:

| page | kinds |
| --- | --- |
| reflections | ref |
| objectives | obj, tsk, rsk |
| workbench | hyp, bel, rsk |
| witnesses | obs |
| handoffs | obs (gated: `tags.lifecycle` must include `handoff` or `session`) |
| team-metrics | ver, bel |
| agent-profile | bel (gated: `tags.entities` non-empty) |
| user-profile | bel (gated: `tags.entities` non-empty) |

Example call: `{ "name": "objectives", "project": "recall", "limit": 20 }`

### recall_subgraph

Tag-composed retrieval over active cells: every listed kind, project, topic,
entity, and time bound acts as an AND filter, and within each array family
(topics, entities), every listed value must be present on a cell for it to
match. Results are ordered newest-updated first.

Parameters:
- `kinds` (array of strings, optional)
- `project` (string, optional)
- `topics` (array of strings, optional)
- `entities` (array of strings, optional)
- `since` (string, optional): ISO date/time, filters on last update
- `limit` (number, optional, default 50)

Returns: an array of `{ key, handle, kind, title, updatedAt }`.

Example call: `{ "kinds": ["bel", "rsk"], "topics": ["storage"], "limit": 10 }`

## Writing

### recall_write

Admits a durable write proposal through the admission gate: schema
validation, confidence attenuation, cell construction, and (with a store)
dedup, supersede, and effective-confidence recalculation from graph mass.
Credential-shaped strings never block a write; the cell is marked
`sensitivity: secret` and the response warns, naming the token type.

Parameters:
- `kind` (string, required): one of `dec`, `obs`, `bel`, `tsk`, `obj`,
  `rsk`, `ref`, `ver`, `hyp`, `prg`. Prefer `bel`, `tsk`, `rsk` over flat
  observations when they fit; `contradicts` and `depends_on` edges feed the
  compile packet's conflicts and dependencies sections.
- `title` (string, required)
- `body` (string, required)
- `confidence` (number, required; must be in `(0, 1]`). Confidence above 0.7
  is attenuated unless the proposal carries `verification`, `sourceRefs`, or
  a weighted supports edge.
- `value` (number or null, optional): a finite reading this cell measures; null
  means no measurement.
  Superseding the prior reading extends the numeric series `recall_deltas`
  walks.
- `topics` (array of strings, optional)
- `entities` (array of strings, optional)
- `edges` (array, optional): each entry `{ relation, target, weight? }`
- `sourceRefs` (array of strings, optional)
- `verification` (string, optional): one of `unverified`, `checked`,
  `tested`, `external`
- `programs` (string array, optional): existing `prg` cell keys or handles
  that should watch this cell; unresolvable or non-program targets reject the
  write.
- `hyperedges` (array, optional): memberships to join in existing bundles,
  each `{id, role, weight}`; an unknown hyperedge id rejects the write.
- `props` (object, optional): structured properties stored on the cell. A
  `prg` cell carries its program spec at `props.program`, so a program
  suggestion's `proposal` can be passed back through `recall_write`
  unchanged to admit it.
- `suggestPrograms` (boolean, optional, default true): include
  standing-program suggestions in the response guidance. Setting
  `RECALL_SUGGEST_PROGRAMS=1` in the server's environment is equivalent.

Returns: `{ accepted, id, issues, warnings, attenuations }`, plus `guidance`
on accepted writes. `id` is the new or existing cell's key: an active cell
with the same kind and title (titles compare case- and
whitespace-insensitively) and an identical body is deduplicated rather than
duplicated, and `accepted` is still `true` with a warning noting the dedup.
An explicit `supersedes` edge to an active record takes precedence over text
deduplication: metadata-only corrections must still create their replacement
and retire the named prior record. Link the current active record when making
such a correction. Replaying a completed correction can deduplicate normally.
`issues` is populated only when `accepted` is `false`.

`guidance` is computed against the store at admit time and never persisted:

- `candidateEdges`: up to three similar active cells the new cell does not
  already link, each with the target's key, handle, title, and kind, a
  `relation`, lexical score, and reason. Similarity alone returns `relation: null`;
  the writer must inspect the records before choosing an evidence or dependency
  relationship. Same-kind near-duplicates may conditionally suggest `supersedes`.
  Candidates need up to two distinct matches in subject fields, not just bodies.
- `matchingPrograms`: up to five existing standing programs whose target
  already selects the new cell, each `{ key, handle, title, operation }`.
  Naming a program in the proposal's `programs` field makes the attachment
  durable.
- `kindHint` (optional): present when an `obs` or `dec` cell's text reads
  like an open action, an unconfirmed claim, or a hazard, naming the kind
  (`tsk`, `bel` or `hyp`, `rsk`) that fits better.
- `evidenceHint` (optional): present exactly when confidence was attenuated.
- `programSuggestions`: computed by default; empty when `suggestPrograms` is false or no threshold is met. Each entry
  is `{ operation, reason, proposal }` where `operation` is `watch`,
  `quorum`, or `allocate` and `proposal` is a ready-to-admit `prg` write
  proposal (a topic shared by 5 or more active cells suggests a watch, 4 or
  more open tasks on one topic suggest an allocate, a `contradicts` edge
  onto a belief or hypothesis suggests a quorum; at most 2 suggestions,
  skipping anything an active program already covers). Suggestions never
  write anything themselves.

Example call:

```json
{
  "kind": "obs",
  "title": "WAL mode kept readers unblocked during bulk import",
  "body": "Measured on the event store.",
  "confidence": 0.9,
  "topics": ["storage"]
}
```

Real response against a store already holding a related decision and belief
(the stated 0.9 confidence was attenuated because the proposal carried no
verification, so the response also shows the evidence hint):

```json
{
  "accepted": true,
  "id": "72283dc7-81e8-4a4c-a2dd-f97815301d90",
  "issues": [],
  "warnings": ["unsupported high confidence was attenuated"],
  "attenuations": ["confidence 0.90 -> 0.70"],
  "guidance": {
    "candidateEdges": [
      {
        "target": "63902c26-e531-485b-a3c4-20638ced3534",
        "handle": "dec_6390",
        "title": "Use SQLite WAL mode for the event store",
        "kind": "dec",
        "relation": null,
        "reason": "related active cell; similarity is not evidence of support, contradiction or dependency; inspect before choosing a relationship",
        "score": 0.0000037300670853467745
      },
      {
        "target": "7c4e7afc-074f-486b-b973-8eb3ff45ca93",
        "handle": "bel_7c4e",
        "title": "WAL checkpoints stall under heavy write load",
        "kind": "bel",
        "relation": null,
        "reason": "related claim; inspect both records to determine whether this supports or contradicts it, or establishes no evidence relationship",
        "score": 0.00000140857297883885
      }
    ],
    "matchingPrograms": [],
    "evidenceHint": "confidence was capped at 0.7; supply verification (checked, tested, external), sourceRefs, or a weighted supports edge to keep higher confidence",
    "programSuggestions": []
  }
}
```

## Graph structures

### recall_hyperedge_add

Creates a hyperedge grouping cell members under a kind and title. Members may
be given as bare cell key or handle strings, or as partial member objects;
each is resolved against the store, and an unresolved member raises an error
naming the missing reference.

Parameters:
- `kind` (string, required)
- `title` (string, required)
- `members` (array, required): strings or partial `{ key, role?, ordinal?, weight?, metadata? }` objects
- `metadata` (object, optional)

Returns: the created `Hyperedge`: `{ id, kind, title, members, metadata, createdAt }`.

### recall_hyperedge_show

Expands one hyperedge by id.

Parameters:
- `id` (string, required)

Returns: the `Hyperedge` object, or `{ error: "unknown hyperedge: <id>" }` if
not found.

### recall_hyperedge_list

Lists hyperedges, optionally filtered to those containing a given cell.

Parameters:
- `limit` (number, optional)
- `forCell` (string, optional): a cell key; when given, only hyperedges
  containing that cell are returned

Returns: an array of `Hyperedge` objects.

### recall_dag_analyze

Analyzes a stored DAG overlay for cycles and holonomy witnesses (places where
two structurally different edge-label paths connect the same pair of nodes,
signaling that the overlay's story about how one node leads to another is not
singular).

Parameters:
- `id` (string, required): the DAG overlay id
- `derive` (boolean, optional, default false)

Returns without `derive`: `{ analysis }`, where `analysis` is
`{ overlayId, isDag, topologicalOrder, cycles, witnesses }`. `witnesses` is
empty when the overlay is not a DAG (cycle detection takes priority). Each
witness carries `{ from, to, pathCount, signatures, concern }`.

Returns with `derive: true`: `{ analysis, derived: { accepted, duplicates, rejected } }`.
One `obs` witness cell is derived per holonomy witness; witnesses at or above
a concern threshold additionally derive an `rsk` concern cell; each detected
cycle derives an `rsk` cycle cell. Re-running against an unchanged overlay
counts entirely toward `duplicates`, not `accepted`.

Returns `{ error: "unknown dag overlay: <id>" }` if the overlay id does not
resolve.

Example call: `{ "id": "overlay-1", "derive": true }`

## Programs and health

### recall_program_run

Runs a standing program cell (a deterministic, no-LLM check stored as a `prg`
cell) by key or handle.

Parameters:
- `key` (string, required): the program's cell key or handle
- `derive` (boolean, optional, default false): admit the program's witness
  (if any) as a keyed derived write

Returns: `{ id, operation, tripped, witness, derived }`. `operation` is one of
`score`, `emit_witness`, `tag_projection`, `watch`, `drift`, `quorum`,
`trend`, `reflex`, `allocate`. `tripped` is present on `watch`, `drift`, and
`trend` runs. `witness` is present when the run produced one: always for
`quorum` and `emit_witness`, on `watch`/`drift`/`trend` only when tripped,
on `reflex` when any member fired, and on `allocate` when the selected set
changed; `witness` here is just the witness title.
`derived` is `{ accepted, duplicateOf }` when `derive` was requested and the
run produced a witness; a run with no witness (an untripped watch, for
example) omits it. Returns `{ error: "unknown program: <key>" }` if the key
does not resolve to a cell.

Program cells are authored through ordinary writes: the spec format
(operations, target selectors, per-operation params) is documented in
`docs/cli.md` under Programs and evals.

Example call: `{ "key": "prg_watch_conf", "derive": true }`

### recall_program_runs

Lists program run history, optionally filtered to one program.

Parameters:
- `key` (string, optional): a program cell key or handle; when given, only
  runs for that program are returned
- `limit` (number, optional)

Returns: an array of `{ id, operation, tripped, witness }`. Returns
`{ error: "unknown program: <key>" }` if `key` is given but does not resolve,
or `{ error: "program run history is unavailable on this store" }` if the
underlying store does not support run history.

### recall_eval_run

Runs the default model-free eval suite (pure, read-only checks over the
store: search/semantic/compile smoke tests plus structural invariants like
key-handle consistency, edge-target resolution, effective-confidence bounds,
depends-on acyclicity, and prefix resolution).

Parameters:
- `derive` (boolean, optional, default false): admit the eval result as a
  keyed derived `ver` cell
- `project` (string, optional): buckets the derived `ver` witness per
  project; only meaningful with `derive: true`

Returns: `{ name, passed, score, cases }`, where `cases` is an array of
`{ name, passed }`. With `derive: true`, an additional `derived: { accepted, duplicateOf }`
field is included. The derivation key buckets by calendar day (UTC), suite
name, and project: only the first `derive: true` run on a given day (per
suite and project) admits a new witness cell, and later runs the same day
report `duplicateOf` even when the outcome changed.

The tool always runs the default suite; there is no suite parameter. Custom
suite JSON is CLI-only (`recall eval run --json suite.json`).

### recall_deltas

Numeric value series with deltas: the changes-to-truth history. Walks a
cell's supersede lineage (or, with `topic: true`, every reading tagged with
the topic) oldest-first and returns rows of `at` (the timestamp), `value`,
`delta`, `key`, and `title`. With `csv: true` the result is CSV text
(`timestamp,value,delta,key,title`) instead of JSON.

Parameters: `target` (cell key, handle, or topic; required), `topic`
(boolean), `csv` (boolean), `limit` (number, default 1000 newest rows).

### recall_health

Produces a memory health report: belief pressure (support/contradiction
weight per belief, with a trust/watch/reverify/downgrade recommendation),
stale cells (expired, due for reverification, or aged past their stability
class), contradiction and concern edges between active cells, dangling edges
(whose target no longer resolves to a cell), provenance concentration risk,
critical warnings, and suggested next actions.

Parameters:
- `derive` (boolean, optional, default false): admit a day-bucketed witness
  cell summarizing the report
- `detail` (`"summary"` or `"full"`, optional, default `"summary"`): choose
  compact findings for routine use or complete findings for an explicit audit

Returns the `MemoryHealthReport` fields: `{ createdAt, stats, provenance, beliefs, stale, contradictions, dangling, criticalWarnings, nextActions }`.
The default adds `detail: "summary"`, complete `findingCounts`, and explicit
`omittedFindings` counts. It shows up to eight beliefs, stale findings, examples
of each challenge relation, unresolved targets, critical warnings, and producers.
Titles and review text are previews; retained stable IDs support exact expansion.
Provenance aggregate metrics and unresolved-edge totals still use every analyzed
record. `detail: "full"` returns the original complete report shape and titles;
its unresolved-target examples retain their existing ten-example bound.
The report analyzes every active cell in the selected store; `provenance.totalCells`
records its coverage. Context compilation uses task-scoped health instead.
The legacy `contradictions` array combines authored `contradicts` and operational
`concerns` findings; use each finding's `relation`. Counts and review actions in
context packets distinguish them. A concern does not assert that the target is
false, and an authored contradiction is not an independently established proof.
The legacy `dangling` object includes `byReason: { missing, ambiguous }` and a
`reason` on each example. Ambiguous targets are reported without guessing or
modifying edges. Other lookup errors still fail instead of becoming findings.
With `derive: true`, a `derived: { accepted, duplicateOf }` field is appended.
Derivation always uses the complete analysis, independently of the display mode.
Because the derivation key is bucketed by calendar day (UTC), only the first
`derive: true` call on a given day admits a new witness cell; later calls the
same day report `duplicateOf` regardless of whether the report content
changed.

Next: `docs/integrations.md` wires this server into Claude Code and Codex;
`docs/cli.md` covers the CLI surface over the same store.
