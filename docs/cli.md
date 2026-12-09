# Recall CLI reference

`recall` is the command line interface to the Recall memory substrate: typed
memory cells stored in SQLite, admitted through schema and firewall checks,
compiled into compact context packets, and organized into per-project stores.
Every verb accepts `--db <path>` to point at a specific SQLite file, or
`--project <slug>` to route by project slug. Recall resolves a route in this
order: an explicit `--db`, then `--project <slug>`, then the `RECALL_DB`
environment variable, then the deepest registered project whose root
contains the current directory, and otherwise the home store at
`~/.recall/db/home.sqlite3`. `RECALL_DB` is consulted only when neither flag
is passed; a flag always wins. The whole `~/.recall` tree (home store,
project registry, service logs) relocates with the `RECALL_HOME`
environment variable.

Run `recall` with no arguments (or `recall help`) to print the full command
list. Run `recall version` to print the CLI name and version as JSON.

## Projects and routing

**`recall project init`** (alias: **`recall init`**) registers the current
directory (or `--root path`) as a project in the central registry at
`~/.recall/db/registry.sqlite3`. Each project gets its own SQLite file under
`~/.recall/db/`.

```sh
recall project init --slug my-project --root .
recall project init --slug my-project --description "backend service" --db /custom/path.sqlite3
```

Flags: `--slug name` (defaults to a slugified directory name), `--description
text`, `--root path` (defaults to the current directory), `--db path` (use a
specific database file instead of the default per-project location).

**Automatic projects.** A session no longer needs `project init`. When the MCP
server or the SessionStart hook starts in a folder that no registered project
covers, that folder is registered; inside a git repository the repository's
main working tree is registered instead, so every subfolder and every clone
share one graph. A linked worktree (`git worktree add`, as parallel agent
sessions use) is never a project of its own: it routes to the same place in
its main working tree, wherever the worktree folder lives, so every session on
a repository shares the repository's graph (this needs git 2.31 or later). Folders that would capture unrelated work through ancestor routing are
never registered: the filesystem root, a volume root such as
`/Volumes/Drive`, a temp root, your home folder and its ancestors, and
anything inside `RECALL_HOME`. Ordinary CLI commands never register a folder.
Set `RECALL_AUTO_PROJECT=0` to turn this off.

**`recall project ensure`** applies the same rule on demand to the current
directory (or `--root path`) and prints the route with `autoRegistered`.

**`recall project consolidate`** folds graphs that should not be separate into
the project that covers them. It is a dry run unless `--apply` is given. By
default it folds linked worktrees that were registered as projects of their
own; with `--include-nested` it also folds a folder registered inside another
registered project (these are listed under `held` otherwise, since a nested
project can be deliberate). Cells keep their ids, provenance and edges; a key
the parent already holds is left alone; per-graph memory-health and eval-run
snapshots are not carried over. The child registration is removed and its
database (with its WAL files) is moved to `RECALL_HOME/archive/`, never
deleted. Before the first change the registry and each receiving database are
snapshotted into `RECALL_HOME/archive/<time>-backup/`, and a JSON manifest of
the run is written beside them. A session still holding a folded database open
keeps writing to the archived file until it restarts.

```sh
recall project consolidate                  # show the plan
recall project consolidate --apply          # fold worktree graphs
recall project consolidate --apply --include-nested
```

**`recall project import-home <slug>`** copies the home graph's cells whose
`project` tag names this project (matched by slug, so `MyGame` and
`mygame` both match) into the project's graph, through the same admission
path as `recall import local`. Dry run unless `--apply`; re-running is
idempotent.

**Project-first compile.** On a project route `recall compile` reads only the
project graph when it has any relevant cell; otherwise it borrows home cells
tagged with the project, then the whole home graph, labelling those lines
`[graph:home]` (see `recall_compile` in docs/mcp.md). `--no-home-fallback` or
`RECALL_HOME_FALLBACK=0` turns this off. A borrowed id such as `home:<key>`
expands from the project folder: `recall cell show` and `recall impact` read
the graph a qualified id names.

**`recall project list`** prints every registered project as JSON: slug, root
path, database path, description, and creation time.

**`recall project where`** (alias: **`recall where`**) prints how the current
invocation would route: which scope it resolved to (`explicit`, `project`, or
`home`), the resolved database path, and the reason. When it resolves to
`home`, the output also lists every local graph that a federated read spans
(see Reading, below).

```sh
recall where
recall project where --project my-project
```

## Team memory through git

A repository's project graph can travel with the repository. Recall stores the
shareable cells as git objects under the hidden ref `refs/recall/memory`, one
JSON file per cell, and pushes that ref to the same remote as the code. It
never appears in branches, checkouts or pull-request diffs.

```sh
recall git init      # opt this repository in: registers the repo root, installs the pre-push hook, pulls
recall git pull      # fetch teammates' memory and merge it into the local graph
recall git push      # pull, then commit and push this clone's shareable memory
recall git status    # hook state, local memory commit, shareable and withheld counts
recall git auto      # what the SessionStart hook runs (see below)
```

Flags: `--remote name` (default `origin`), `--root path` (default the current
directory).

**What is shared.** Authored content only: kind, title, body, tags, edges,
lineage, provenance, stated confidence and status. Scores each machine
recomputes (effective confidence, currency, salience) and the local project
slug stay local. Never shared: cells with `sensitivity: "secret"`, cells whose
text looks like a credential or personal data (the same screen the write gate
uses), cells with `props.localOnly: true`, and memory-health and eval-run
snapshots (`drv_memory_health_*`, `drv_eval_run_*`), which each clone computes
for itself; snapshots already on the ref are skipped on pull and dropped from
it on the next push. Edges that point at a withheld
cell are dropped from the shared copy. A cell a clone withholds is never
overwritten by a teammate's version.

**How clones merge.** For each cell, authored fields come from the newer edit
(`updatedAt`), edges are the union of both sides, and status only moves
forward (active, then superseded, then annexed), so a teammate's supersession
retires the old memory everywhere. The merge is commutative, associative and
idempotent, so clones converge whatever order they sync in. `recall git push`
always pulls first and records a merge commit, and retries if a teammate
pushed in between. Each memory commit names the branch and commit the code was
on when it was written.

**When sync happens.** Opting in is explicit: nothing is published until
someone runs `recall git init` in the repository. After that, the pre-push
hook sends the memory ref with every `git push` (it never blocks the push),
and at session start `recall git auto` fetches and merges teammates' memory.
A fresh clone of a repository whose remote already carries
`refs/recall/memory` joins automatically: the hook is installed and the team's
memory is merged. Set `RECALL_GIT_SYNC_AUTO=0` to skip the session-start sync.
The hook lives in the repository's shared hooks folder, so a `git push` from
any linked worktree sends the memory too; `recall git push`, `pull` and `auto`
run from a worktree use the main project's graph.

An existing pre-push hook that Recall did not write (git-lfs installs one) is
kept, not replaced: `recall git init` moves it to `pre-push.recall-chained`
and reports `chained`. Recall's hook runs it first with the same arguments and
input, and if it fails the push stops there, as before; memory is sent only
after it passes. If the tool that owns that hook writes it again over Recall's,
the next `recall git init` notices the copy and chains it again. If a
different hook is there while the chained slot is taken, nothing is touched
and `init` reports `foreign-hook`.

**Only a repository's own graph is synced.** When the graph a repository
routes to is rooted at a registered folder above it, `recall git init`,
`push` and `pull` refuse and `recall git auto` reports `joined: false`, so
memory from outside the repository is never published to its remote.

**The repository is the source of truth.** The graph under the Recall home is
a local index of `refs/recall/memory`. A fresh clone joins with `recall git
auto` and rebuilds every shareable cell with no prior local graph, and a
deleted local graph is restored by `recall git pull`. What is never in the
repository, and so is lost with the local graph: withheld cells (secret,
credential-like or `props.localOnly`), hyperedges, DAG overlays, semantic
vectors, run ledgers and locally derived scores. Run `recall reindex
--missing-only` to embed newly pulled cells.

## Reading

These verbs open a store read-only when possible. When routing resolves to
the home scope with no explicit `--db` or `--project`, the read verbs span a
federation of every local graph (home plus every registered project) rather
than just the home file: `compile`, `search`, `cell show`, `diff`, `deltas`,
`health` (without `--derive`), `hyperedge show`, `hyperedge list`,
`dag show`, `dag list`, `dag analyze` (without `--derive`), and
`program list`. `status` and `storage` always open the single routed store.

Three read surfaces exist only over MCP and have no CLI verb: semantic
search (`recall_semantic`), curated pages (`recall_page`), and tag-composed
subgraph queries (`recall_subgraph`). See `docs/mcp.md`.

**`recall status`** prints the CLI name and version, the resolved route, and
store statistics (cell counts, active/superseded breakdown, and similar
summary figures).

```sh
recall status --project my-project
```

**`recall storage`** prints storage statistics for the resolved database:
`databasePath`, `databaseBytes` (including the `-wal` and `-shm` sidecar
files), per-table row counts, `averageCellBytes`, and `maximumCell` (the
largest cell's key, handle, title, and byte size).

```sh
recall storage --project my-project
```

**`recall compile "task"`** compiles a context packet for the given task
description: the top-ranked cells plus a memory health summary, formatted as
compact text. Flags:

- `--words 900`: target word budget for the complete rendered packet, including headings and bullets (default 900).
- `--limit 10`: maximum number of cells to include (default 10).
- `--no-health`: omit the memory health summary.
- `--inline-refs`: inline the resolved values of any reference fields instead
  of leaving them as pointers.
- `--ref-params`: include reference parameters in the inlined output.

Compile is precision-gated before fusion: canonical query terms are Unicode
normalized, lowercased, deduplicated, and stripped of closed-class stopwords.
Context routing also removes procedural/rating filler such as `test it out`
and `make it 10/10`, plus generic tool-invocation phrasing such as `can you
review using Recall`. The name remains a topic in requests such as `improve
Recall` and `Recall retrieval`. Single-topic requests prefer matching handles,
titles, tags, or summaries. Within that candidate pool, authored entity tags
prefer memories about the named subject over incidental mentions; compound
names such as `Recall-Personal` retain their parent identity. Untagged corpora
keep the lexical behavior, and requests with no subject-field matches fall
back to body text. Multi-term queries prefer matching authored identities and
retain untagged lexical candidates; if no identity matches, ordinary lexical
retrieval remains available. The strongest lexical candidate also remains
eligible when it outranks every subject match: a shared tool tag is not an
explicit user filter. Version suffixes and repository namespaces preserve the
parent identity (for example, `Example Game 2.1` and `owner/project`). A second, bounded route
interleaves up to two recent subject records (`floor(limit/4)`, capped at two)
that satisfy the same distinct-term gate in handles, titles, tags or summaries.
They are marked `via(recent_subject)`. The strongest lexical result stays first;
limits below four do not reserve recent slots. Eligibility is applied before
limits in each database and across the read union. This is lexical retrieval
with identity and recency routes, not semantic paraphrase understanding.
Imported code-symbol observations receive the same lexical discount as
reference stubs unless the task explicitly names a symbol or source file.
References marked checked, tested, or external with at least one source link
retain ordinary lexical weight in task packets; their kind alone does not make
them stubs. This does not independently verify their contents.

Explicit identifiers constrain lexical seeds before result limits. Examples
include `project-7391`, `issue 43`, `QPLIB 8616`, and `route.ts`. The compiler
checks the complete question for these identifiers, including after the first
eight ranking terms, and requires a literal match for at least one of up to 32
named identifiers. Alternatives let comparisons retrieve separate records for
each instance. FTS stemming and LIKE substrings cannot satisfy this identifier
check. A bare quantity or year is not assumed to identify an instance. The
`identifier_anchors` compiler entry reports the constraint; authored graph
dependencies may still expand beyond it. Ordinary search keeps its broad
behavior.

When no concrete anchor remains, compile returns a loud miss. A one-anchor task requires that anchor, tasks with two to five anchors require two
distinct matches, and longer tasks require three. Cells that fail this gate do
not seed graph traversal. Health findings and suggested actions are limited to
the selected/reachable context rather than the entire graph. Health checks
inspect those cells directly, even when they fall outside the global health
sample. Future review/expiry dates alone do not mark a cell stale.
Primary rows and expansion entries show `updated(YYYY-MM-DD)` from the record's
`updatedAt`. This is a record update date, not the date when a claim became true.
Inspect bodies, sources, and correction relationships before treating a
historical claim as current. Lexical eligibility does not establish that a
record answers the question; unrelated matches can still pass a coverage gate.

Budget trimming removes optional detail and secondary expansion-index entries
before primary retrieval rows. Conflicts, risks, stale warnings, inactive
dependencies, and standing-program routes are protected. If the audit skeleton
and protected routes exceed a very small budget, `compiler_state` reports
`budget_overflow_words` explicitly. The library's `wordCount` is the actual
whitespace word count of `formatContextPacket(packet)`; the full traversal key
list remains available as `expansionHandles` even when the rendered index is
trimmed. Word budgets are not model-token budgets.

```sh
recall compile "what should I remember before this task?" --project my-project
recall compile "release checklist" --words 500 --limit 5 --project my-project
```

**`recall search "query"`** runs lexical FTS5/BM25 search and prints the
query plus a list of hits. It uses the same canonical tokenizer but deliberately
keeps high-recall any-term semantics and does not remove procedural terms;
task compilation applies the stricter intent and coverage gates described
above. `--limit 10` caps the number of hits (default 10).

```sh
recall search "routing" --project my-project
```

**`recall diff --since <when>`** reports what changed in the resolved store
since a timestamp: new cells (created inside the window), updated cells
(created before the window but updated inside it), supersede events (a cell
admitted inside the window whose `supersedes` edge demoted an older cell),
and new hyperedges. `--since` accepts an ISO timestamp or a relative window
with an `m`, `h`, `d`, or `w` suffix: `30m`, `2h`, `7d`, `4w`. Output is JSON
by default; `--summary` renders the markdown summary that the Claude Code
session hook injects at session start (see `docs/integrations.md`). Flags:

- `--kinds a,b`: only count cells of the listed kinds.
- `--summary`: render markdown instead of JSON.
- `--max-items 12`: cap each section of the result (default 12).

```sh
recall diff --since 7d --summary --project my-project
recall diff --since 2026-07-01T00:00:00Z --kinds dec,rsk --max-items 5
```

An empty window renders `_No activity in this window._` under the summary
header. A populated summary looks like:

```
# Recall diff in project `my-project` since 2026-06-27T00:00:00.000Z

**Summary:** 2 new cells · 1 updated · 0 new edges · 0 supersede events

## New cells (2)
- `1750a919` [dec] Adopted the v5 routing layer
- `4ae7579e` [obs] Peek reads the cells schema
```

**`recall deltas <cell|topic> [--topic] [--csv]`** prints the numeric value
series for a cell's supersede lineage, or for every reading tagged with a
topic when `--topic` is set. JSON by default (rows carrying `at`, `value`,
`delta`, `key`, `title`); `--csv` emits `timestamp,value,delta,key,title` for
spreadsheets and plotting. Cells record a reading through the proposal's
`value` field; superseding the prior reading extends the series. The CLI
always prints the full series: the generic `--limit` flag has no effect on
this verb. The MCP counterpart, `recall_deltas`, does accept a `limit`
(default 1000 newest rows).

**`recall cell show <key-or-handle>`** inspects a single cell: full content,
footprint (word and byte counts, tag counts, edge counts), incoming and
outgoing edges, derivation lineage, and any expansion handles it exposes. The
target can be a cell key, a short handle, or a handle with a field reference
(for example `handle#scores.effective`).

A field reference returns only the cell identity, status and `requestedField`
(path, exact value and preview). `#content.title`, `#content.summary` and
`#content.body` alias the flat content fields. Unknown fields raise an error.
Use `--summary` to omit the body and show provenance plus up to 20 compact
relationship summaries. A plain `cell show` retains the complete inspection
output. Short hex prefixes use an indexed lookup; ambiguous handles and
prefixes require a longer ID. Federated graph qualifiers constrain resolution.

```sh
recall cell show a1b2 --project my-project
recall cell show 'a1b2#content.summary' --project my-project
recall cell show a1b2 --summary --project my-project
```

**`recall impact <key-or-handle>... [--depth 4] [--limit 50]`** traces what
must be reviewed if one or more cells trip. The transitive `affected` set
follows authored impact direction: if `A depends_on B` or `A derived_from B`,
then a trip on B reaches A; if A `supports`, `contradicts`, or `concerns` B,
then a trip on A reaches B. The one-hop `attached` set includes an active
superseding replacement, cells sharing an exact `sourceRefs` value, and cells
in the same hyperedge. Attachments are reported without being treated as
causal. Inactive downstream cells are skipped, traversal is cycle-safe, and
the depth and result caps are included in the JSON report. `truncated` is true
whenever either bound omits an otherwise eligible affected or attached target.

```sh
recall impact a1b2 c3d4 --depth 4 --limit 50 --project my-project
```

## Writing

Recall never accepts free-form writes: every write is a proposal JSON object
that passes through validation and the admission gate.

A proposal has this shape:

```json
{
  "kind": "obs",
  "title": "Release check passed",
  "body": "The local package passed tests and npm pack dry-run.",
  "confidence": 0.92,
  "summary": "npm pack dry-run and test suite both passed",
  "topics": ["release", "ci"],
  "entities": ["recall-memory-substrate"],
  "sourceRefs": ["ci-run-4821"],
  "verification": "tested",
  "sensitivity": "private",
  "origin": "human",
  "edges": [
    { "relation": "supports", "target": "a1b2", "weight": 0.8 },
    { "relation": "depends_on", "target": "c3d4", "weight": 0 }
  ]
}
```

`kind` must be one of: `dec`, `obs`, `bel`, `tsk`, `obj`, `rsk`, `ref`, `ver`,
`hyp`, `prg` (decision, observation, belief, task, objective, risk,
reference, verification, hypothesis, program). `title` and `body` are
required strings; `confidence` is a number in `(0, 1]`. Optional fields
include `owner`, `project`, `tenant`, `summary` (a short one-line summary),
`topics`, `entities`, `lifecycle`,
`quality`, `subject`, `sourceRefs`, `uncertainty`, `concern`, `operation`
(`create`, `update`, `supersede`, `link`, `annex`), `origin` (`human`, `llm`,
`daemon`, `connector`, `program`, `external`), `verification` (`unverified`,
`checked`, `tested`, `external`), `sensitivity` (`public`, `private`,
`secret`), `stability` (`ephemeral`, `volatile`, `stable`), `expiresAt`,
`reverifyAfter`, `flags` (an object of booleans `{annexed, locked, pinned,
requiresReview, allowBackgroundUse}`; `pinned` resists decay), `props` (a
structured object payload; on a `prg` cell, `props.program` carries the
standing-program spec, see Programs and evals), `value` (a finite number this cell measures; supersede the prior reading and the lineage forms the delta series readable with `recall deltas`), `programs` (existing prg cell keys or handles that should watch the cell), and `hyperedges` (memberships to join in existing bundles, each `{id, role, weight}`). Membership targets must exist or the write is rejected, the same contract as edge targets.

Edges are directed and signed: `relation` must be one of `supports`,
`contradicts`, `concerns`, `depends_on`, `supersedes`, `derived_from`, with
`target` naming the cell key or handle it points at. Weight conventions are
enforced: `supports` weight must be positive, `contradicts` and `concerns`
weight must be negative, and `depends_on`, `supersedes`, `derived_from`
weight must be `0`.

**`recall validate --json proposal.json`** checks a proposal against the
schema without writing anything. Prints `{ ok, issues }` and exits 0 if
valid, 1 if not. Pass `-` to read the proposal from stdin.

**`recall admit --json proposal.json`** (alias: **`recall write-propose`**)
validates and, if accepted, writes the cell. Credential-shaped strings do
not block the write: the cell is marked `sensitivity: secret` and the
result carries a warning naming the token type (see the safety practices
in [overview.md](overview.md)). Prints the admission result (accepted cell, or
issues/warnings if rejected) and exits 0 if accepted, 1 if rejected. Pass
`-` to read the proposal from stdin. A proposal built from the write
template must replace every field's instruction text: admission rejects any
field whose submitted value still equals its template description (the
fill-or-reject rule the write gate's re-injected template relies on; see
`docs/integrations.md`).

On an accepted write, the printed result also carries a `guidance` object,
computed against the store at admit time and never persisted:

- `candidateEdges`: up to three similar active cells the new cell does not
  already link, each with the target's key, handle, title, and kind, a
  `relation`, lexical score, and reason. Similarity alone returns `relation: null`;
  inspect the records before selecting support, contradiction, or dependency.
  A same-kind near-duplicate can suggest `supersedes`, conditional on it actually
  replacing the prior record. Candidates must match up to two distinct query
  terms in handles, titles, tags or summaries. The cell itself, already linked
  targets, and `prg` cells are excluded.
- `matchingPrograms`: up to five existing standing programs whose target
  already selects the new cell, each `{ key, handle, title, operation }`, so
  the writer knows what will watch the cell without asking. Naming a program
  in the proposal's `programs` field makes the attachment durable.
- `kindHint` (optional): present when an `obs` or `dec` cell's text reads
  like an open action, an unconfirmed claim, or a hazard, naming the kind
  (`tsk`, `bel` or `hyp`, `rsk`) that would put it in the matching compile
  section.
- `evidenceHint` (optional): present exactly when confidence was attenuated,
  stating what keeps higher confidence (verification, sourceRefs, or a
  weighted supports edge).
- `programSuggestions`: empty unless suggestions are enabled (below). Each
  entry is `{ operation, reason, proposal }` where `operation` is `watch`,
  `quorum`, or `allocate` and `proposal` is a ready-to-admit `prg` write
  proposal. Suggestions never write anything themselves: admitting the
  proposal is always a separate, explicit call.

Flags:

- `--no-suggest-programs`: omit standing-program suggestions, which run by
  default. A topic shared by 5 or more active cells suggests a watch
  program, a pool of 4 or more open tasks on one topic suggests an allocate
  program, and a `contradicts` edge onto a belief or hypothesis suggests a
  quorum program targeted at it. Topics and targets already covered by an
  active program are skipped, and at most 2 suggestions are returned.
  Setting `RECALL_SUGGEST_PROGRAMS=0` in the environment disables
  suggestions the same way; `--suggest-programs` is accepted for
  compatibility and forces them on.
- `--no-guidance`: omit the guidance block entirely.

Rejected writes carry no guidance.

```sh
recall validate --json proposal.json
recall admit --json proposal.json --project my-project
recall admit --json proposal.json --no-suggest-programs --project my-project
recall admit --json proposal.json --no-guidance --project my-project
```

## Graph structures

**Hyperedges** group an arbitrary set of cells under a labeled relationship
that a plain directed edge cannot express (for example, a multi-cell
decision record).

- `recall hyperedge add --json edge.json`: creates a hyperedge. The JSON
  needs `kind`, `title`, and `members` (an array of cell keys/handles or
  `{ key, role, ordinal, weight?, metadata? }` objects); `id`, `metadata`,
  and `createdAt` are optional. Every member must resolve to an existing
  cell.
- `recall hyperedge show <id>`: prints one hyperedge by id.
- `recall hyperedge list [--limit 10]`: lists hyperedges, most recent first.

**DAG overlays** attach an explicit directed-acyclic-graph structure over a
set of cells, independent of the cells' own edges.

- `recall dag add --json overlay.json`: creates a DAG overlay. The JSON needs
  `title`, `nodeIds` (cell keys/handles), and `edges` (`{ source, target,
  label?, weight? }`); `id`, `metadata`, and `createdAt` are optional.
- `recall dag show <id>`: prints one overlay by id.
- `recall dag list [--limit 10]`: lists overlays, most recent first.
- `recall dag analyze <id>`: computes structural analysis over the overlay
  (for example topological ordering or cycle detection results). Add
  `--derive` to also admit the analysis findings as derived cells in the
  store.

```sh
recall hyperedge add --json edge.json --project my-project
recall dag analyze dag_1 --derive --project my-project
```

## Programs and evals

A program is a standing, deterministic, no-model check stored as a `prg`
cell. The spec lives at `props.program` on the cell, so a program is written
with an ordinary `recall admit`:

```json
{
  "kind": "prg",
  "title": "watch program: storage",
  "body": "Trips when the average effective confidence of storage cells moves.",
  "confidence": 0.6,
  "topics": ["recall-programs"],
  "props": {
    "program": {
      "schemaVersion": "recall.program.v1",
      "operation": "watch",
      "description": "watch storage confidence",
      "target": { "topics": ["storage"] },
      "params": { "delta": 0.2 }
    }
  }
}
```

`schemaVersion` must be exactly `recall.program.v1`. `operation` is one of
`score`, `emit_witness`, `tag_projection`, `watch`, `drift`, `quorum`,
`trend`, `reflex`, `allocate`. `description` is optional.

`target` selects the member cells the operation runs over. Its fields
compose: `keys` (cell keys or handles), `query` (a lexical search),
`topics`, `entities`, `kinds`, `hyperedge` (a hyperedge id, optionally
narrowed to one member `role`), and `limit` (default 50, capping the final
member set). When no `target` is given, members come from the program cell's
own outgoing edges; if it has none, the program's own topics select members
(and a program with no topics selects every active non-program cell). When a
`target` is given, the program's outgoing edges still add their targets on
top of the selection.

`params` depend on the operation:

- `watch` and `drift`: `delta` (trip threshold, default 0.15), `measure`
  (default `effective_confidence`), and `concernTarget` (a cell the derived
  witness attaches a `concerns` edge to).
- `trend`: `window` (series length, default 8), `delta` (slope threshold,
  default 0.1), `streak` (consecutive same-direction steps, default 3), and
  `measure`.
- `quorum`: `k` (approvals required, default 2), `minEff` (minimum effective
  confidence to count as approving, default 0.7), and `distinctActors`
  (default true: approvals must come from distinct producers).
- `reflex`: `personality`, a uint32 read as a 32-entry truth table (lut5)
  over five fixed boolean inputs, in order: effective < 0.5, currency < 0.5,
  `requiresReview`, `pinned`, `annexed`.
- `allocate`: `limit` (selection size, default 8). Per-cell factors are read
  from each member's `props.work` (`impact`, `uncertainty`, `concern`,
  `dependencyWeight`, `reversibility`, `novelty`, `cost`); a factor missing
  there falls back to the cell's live scores or a fixed default.
- `tag_projection`: `family` (the tag family to project, default `topics`).
- `position` (reserved, any operation): orders programs within an operator
  tick. Non-negative integers sort from the start (default 0); negative
  values count from the end (`-1` runs last).

`measure` accepts `member_count`, `effective_confidence`, or a dotted field
path over the cell (for example `scores.concern`).

Witness behavior varies by operation: `quorum` and `emit_witness` produce a
witness on every run; `watch`, `drift`, and `trend` only when tripped;
`reflex` when any member fired; `allocate` when the selected set changed;
`score` and `tag_projection` never produce one.

The program verbs:

- `recall program run <key-or-handle>`: runs one program cell and records
  the run. Add `--derive` to admit the run's output as a derived cell.
- `recall program list`: lists program cells with their operation,
  description, and run count.
- `recall program runs [<key-or-handle>] [--limit 10]`: lists run history,
  optionally filtered to one program.
- `recall program show-run <id>`: prints one recorded run in full.

```sh
recall program run drift-check --derive --project my-project
recall program runs drift-check --limit 20 --project my-project
```

An eval is a cheap, deterministic suite of checks over the store itself
(search/semantic/compile smoke tests plus structural invariants such as
key-handle consistency, dangling edge targets, confidence bounds, and
acyclic `depends_on`), with no model call and no mutation of the store it
inspects.

- `recall eval run [--json suite.json|-]`: runs the default suite, or a
  custom suite JSON (an object with `name` and `cases`); pass `-` to read
  the suite from stdin. Add `--derive` to admit the result as a derived
  cell. The derivation key buckets by calendar day (UTC), suite name, and
  project: the first `--derive` run on a given day admits a new `ver`
  witness, and later runs the same day report `duplicateOf` even when the
  outcome changed. Custom suites are a CLI-only feature; the MCP
  `recall_eval_run` tool always runs the default suite.
- `recall eval list [--limit 10]`: lists recorded eval runs.
- `recall eval show <id>`: prints one recorded eval run in full.

The default suite checks operation and sampled structural invariants; it does
not measure task accuracy. Custom `search`, `semantic`, and `compile` cases can
specify `expectedIds` (all must appear), `forbiddenIds`, `minResults`, and
`maxResults` (`0` asserts an empty result). IDs are exact stable keys; qualify
them with a graph in a union. Compile cases check IDs visible in the final
budgeted evidence, not hidden expansion handles or the echoed objective.
`expectContains` also excludes the echoed objective and compiler metadata.
The library's supplied `now` is passed into compilation for reproducible runs.

```json
{
  "name": "project-evidence-regression",
  "cases": [
    { "name": "verified fix", "kind": "compile", "task": "project atomic writes", "expectedIds": ["replace-with-the-evidence-key"], "maxWords": 900 },
    { "name": "unknown subject", "kind": "compile", "task": "unknown-project-needle", "maxResults": 0 }
  ]
}
```

Results report `retrievedIds`, `missingIds`, `forbiddenFound`, and `countOk`.
Ambiguous handles are counted by the identity invariant; ambiguous relationship
targets fail the edge invariant. Unexpected resolver errors fail verification
instead of being treated as successful ambiguity handling.

```sh
recall eval run --derive --project my-project
recall eval run --json suite.json --project my-project
```

**`recall health [--summary] [--derive]`** analyzes overall memory health: belief
pressure, stale findings, authored contradictions, operational concerns, dangling edges, provenance health,
and critical warnings. It examines all active cells in the selected store or
read union; `provenance.totalCells` records the analyzed count. This is a full
explicit health scan, while compile health stays scoped to the task's records.
The legacy `contradictions` array contains both `contradicts` and `concerns`
findings. Inspect `relation`: a concern does not assert that its target is false,
and a contradiction edge is an authored claim requiring evidence review.
Context counts and next actions distinguish the two relations.

The CLI returns the full report by default. `--summary` keeps complete
`findingCounts` and explicit `omittedFindings` counts while showing up to eight
examples per category (including each challenge relation and top producers).
Titles and review text become previews, with stable IDs retained for expansion.
This changes presentation only; the scan and any derived witness stay complete.
MCP health uses this compact view by default and offers `detail: "full"`.

The legacy `dangling` object reports unresolved targets with `byReason.missing`
and `byReason.ambiguous` counts and a `reason` on each example. An ambiguous
handle does not crash the report or select an arbitrary target. Inspect source
evidence and disambiguate before repairing or removing a relationship; this
read does not mutate the graph. Unexpected storage errors are not hidden as
ordinary unresolved links.

Add `--derive` to admit the report as a derived
witness cell; the derivation key is bucketed by calendar day (UTC) and
project, so only the first `--derive` on a given day admits a new witness,
and later runs the same day report `duplicateOf` regardless of whether the
report changed.

**`recall operate once [--derive]`** (bare `recall operate` is the same)
runs one operator cycle: ticks live
scores (currency/salience decay) and runs any due standing programs in one
pass. Add `--derive` to admit derived witnesses from that cycle.

- `recall operate list [--limit 10]`: lists recorded operator cycle runs.
- `recall operate show <id>`: prints one recorded operator run in full.

```sh
recall health --derive --project my-project
recall operate once --derive --project my-project
```

## Netlists

Netlists are a compact, human-readable text serialization of the cell graph:
one line per cell, edge, or schedule directive.

Netlists are a plain-text serialization of a graph: one header line per cell
in the same notation the compile packet uses, one line per edge, readable in
any editor and diffable in git. They are an inspection and snapshot format;
the store itself remains the source of truth.

**`recall render`** serializes every active cell (and its edges) in the
resolved store to netlist text on stdout.

```sh
recall render --project my-project > snapshot.mal
```

**`recall load --file netlist.mal`** parses a `.mal` netlist file and loads
it into the store. `--mode` controls how loaded cells interact with what is
already in the store:

- `replay` (default): re-admits every cell as new writes.
- `verify`: checks the netlist against the current store's state without
  writing.
- `merge`: merges the netlist's cells and edges into the existing store.

```sh
recall load --file snapshot.mal --mode verify --project my-project
```

## Import and export

Import commands follow a dry-run-first discipline: without `--apply`, they
report what would happen (created, superseded, skipped, with per-item
reasons) and write nothing. Pass `--apply` to actually write. Every `--json`
flag on the import verbs accepts `-` to read the payload from stdin, capped
at 128 MiB, the same limit as file input.

Import is idempotent: re-importing the same source data a second time skips
records that are unchanged (matched by a stable per-record fingerprint), and
only writes for records whose content actually changed, which supersede
their prior version rather than duplicating it.

**`recall export [--out file.json]`** writes a full archive of the resolved
store (cells, hyperedges, semantic vectors, DAG overlays, program runs, eval
runs, and operator runs) as JSON. Without `--out`, the archive prints to
stdout.

```sh
recall export --project my-project --out recall-archive.json
```

**`recall import archive --json archive.json [--apply] [--reindex]`** loads a
Recall archive (as produced by `recall export`) into the resolved store.
`--reindex` (only meaningful with `--apply`) re-runs semantic indexing on the
imported cells afterward.

**`recall import mem0 --json mem0.json [--apply]`** imports Mem0-format
memories, normalizing each into a proposal.

**`recall import zep --json zep.json [--apply]`** imports Zep-format facts,
normalizing each into a proposal; superseded facts (those with an
`invalidAt`) supersede their prior imported version.

**`recall import auto-memory [--root path] [--apply]`** imports Claude Code
auto-memory files discovered under `--root` (defaults to
`~/.claude/projects`).

**`recall import local [--global-db path] [--topics a,b] [--limit N]
[--no-hyperedges] [--apply]`** imports cells from another local Recall store
(defaults to the home store) into the resolved store. The selection must be
scoped: pass `--project`, `--topics`, or both; there is no unscoped
import-everything mode. Up to 500 cells are selected by default (`--limit N`
changes the cap), and the summary's `selectionTruncated` flag reports
whether more matching cells existed than the cap let through.
`--no-hyperedges` skips carrying hyperedges over.

```sh
recall export --project my-project --out archive.json
recall import archive --json archive.json --apply --reindex --project my-project
recall import mem0 --json mem0.json --apply --project my-project
recall import zep --json zep.json --apply --project my-project
recall import auto-memory --root ~/.claude/projects --apply --project my-project
recall import local --topics release,ci --limit 200 --apply --project my-project
```

Import verbs exit 1 when at least one item was rejected by admission and
nothing landed in the store; a run with no rejections, including a fully
idempotent no-op re-import, exits 0.

**`recall migrate --from old.sqlite3 [--apply]`** migrates cells from a
pre-Recall database schema into the resolved store (defaults to the home
store), mapping legacy node kinds onto current cell kinds. When the legacy
database carries a `projects` table (a legacy home store), each project row
is also imported into the central project registry, idempotently: a slug,
root, or database path that is already registered skips, and a reserved slug
(such as `home`) is renamed through the standard collision rule with the
rename reported in the output, never applied silently. The migrate summary
reports the registry work as `projects` and `projectRenames` alongside the
cell counts. Dry-run by default; pass `--apply` to write.

```sh
recall migrate --from old.sqlite3 --apply
```

**`recall reindex [--missing-only]`** rebuilds semantic embeddings for cells
in the resolved store. `--missing-only` skips cells that already have a
vector, useful after a bulk import or after migrating a database that
predates semantic search.

Embeddings come from a pluggable backend. The default is a deterministic
local hash embedding (`hash:v1`, no network call). Setting
`RECALL_EMBEDDING_URL` switches to an HTTP backend;
`RECALL_EMBEDDING_MODEL` and `RECALL_EMBEDDING_API_KEY` set the model name
and bearer token sent to it. A failed HTTP call falls back to `hash:v1` for
that cell. The vectors feed semantic search, which is exposed only over MCP
(`recall_semantic`); `reindex` is the CLI verb that maintains them.

```sh
recall reindex --project my-project
recall reindex --missing-only --project my-project
```

## Maintenance and scheduling

**`recall repair-edges [--apply]`** audits legacy relationship targets in the
routed local database. The default is a dry run. It reports planned handle-to-ID
changes and unresolved missing, ambiguous or conflicting-weight targets. With
`--apply`, it normalizes only unambiguous links and refreshes direct evidence
scores in one transaction. An error rolls back the whole repair. Authored text,
weights, lifecycle states and timestamps are preserved; historical supersession
side effects are not replayed. Repeating an applied repair is a no-op.

```sh
recall repair-edges --project my-project
recall repair-edges --apply --project my-project
```

**`recall maintain`** runs one composed maintenance pass over the resolved
store: an operator tick, an eval run, a memory health check, and a semantic
reindex, admitting derived witnesses for each. Add `--all-graphs` to run the
pass over every local graph (home plus every registered project) in one
invocation instead of just the resolved store; each graph's legs run
independently, so a failure in one graph's eval or operator step does not
stop the pass for the others.

```sh
recall maintain --project my-project
recall maintain --all-graphs
```

**`recall service install [--interval-min 60]`** writes a launchd agent
definition (a plist) that runs `recall maintain --all-graphs` on a fixed
interval, default 60 minutes. On macOS, this only writes the plist file to
`~/Library/LaunchAgents/`; it prints the `launchctl load` command you must
run yourself to activate it. The agent uses `StartInterval`, so it fires on
a repeating schedule rather than staying running continuously, and it does
not run immediately on install.

On non-macOS platforms there is no launchd, so `service install` still
writes the plist file (harmless, and portable if copied to a Mac later) but
prints an equivalent crontab line instead, which you can add with `crontab
-e`.

**`recall service uninstall`** removes the plist file and prints the
`launchctl unload` command to run first if the agent is currently loaded
(non-macOS: prints a reminder to remove the equivalent crontab line).

**`recall service status`** (bare `recall service` is the same) prints the
agent's label, file path, and whether the plist file is currently installed.

The plist directory (default `~/Library/LaunchAgents`) and the log
directory (default `~/.recall/logs`) can be relocated with the
`RECALL_LAUNCH_AGENTS_DIR` and `RECALL_LOG_DIR` environment variables.

```sh
recall service install --interval-min 30
recall service status
recall service uninstall
```

## Assistant integrations

**`recall claude sync [--apply]`** (bare `recall claude` is the same) wires
Recall into Claude Code: merges MCP
server registration and hook settings into Claude's settings file, installs
the bundled session hook script and the Recall skills tree (`SKILL.md` plus
the peek and router helper scripts under `~/.claude/skills/recall/`), and
(by default) imports and disables the built-in auto-memory files in favor of
Recall. Flags:

- `--keep-automemory`: leave Claude's built-in auto-memory enabled and skip
  importing it.
- `--write-gate`: enable the Stop-hook write-back gate.
- `--root path`: auto-memory root to import from, if importing.
- `--db path`: override the Recall database the auto-memory import writes
  into (defaults to the home store). The MCP registration itself never
  carries a database path; the installed server resolves its own store (see
  `docs/mcp.md`).

Without `--apply`, it reports what would change and writes nothing; any file
it does change is backed up first (a `.bak` copy of prior content).

**`recall claude status`** reports whether the settings file has Recall's
hooks installed, whether built-in auto-memory is disabled, and whether the
`recall` MCP server is registered (`mcpPath`, `mcpInstalled`).

**`recall codex sync [--apply] [--write-gate]`** (bare `recall codex` is the same) wires
Recall into Codex: installs the packaged Recall skill at
`$CODEX_HOME/skills/recall/SKILL.md`, generates the `/recall` prompt at
`$CODEX_HOME/prompts/recall.md`, merges MCP server registration into Codex's
config, merges a Recall block into `AGENTS.md`, and installs the portable
`SessionStart`, `UserPromptSubmit`, `PostToolUse`, and `Stop` hooks. Same
dry-run-by-default and backup behavior as `claude sync`.

`--write-gate` adds the turn marker, accepted-write receipt, and Stop closure handlers and sets
`RECALL_INTEGRITY_GATE=1` on the registered MCP server. Interactive writes then
use the same admission gate with the complete-template and mandatory-edge
contract; omitted primitives, untouched template instructions, empty edges,
and dangling targets reject. A turn with no durable outcome closes through the
explicit no-write receipt instead of fabricating memory.

**`recall codex status`** reports whether the MCP server is registered, whether
the `AGENTS.md` Recall block is present, whether the skill and prompt are
installed and current, and whether the hook asset and all four registrations
are installed.

Both sync verbs operate on settings files under your home directory and do
not route by project; a `--project` flag is accepted by the parser but has
no effect on the sync command itself. The `recall-mcp` process registered by
Codex does route at runtime: after explicit flags and `RECALL_DB`, it selects
the deepest registered project containing its working directory, then falls
back to home. Passing `--db` to `recall codex sync` pins that MCP registration
to the selected database instead.

```sh
recall claude sync --apply
recall claude status
recall codex sync --apply
recall codex status
```

See `docs/integrations.md` for the full detail on what each integration
installs and how the write-back hooks behave.

Next: `docs/mcp.md` for the MCP tool surface, and `docs/integrations.md`
for hooks, assistant sync, and scheduled maintenance.
