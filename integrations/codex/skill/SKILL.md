---
name: recall
description: Use Recall as Codex's durable operational memory for substantial coding, research, planning, debugging, and multi-step work, and whenever the user asks to remember, recall, resume, inspect prior decisions, or use /recall. Compile relevant memory before relying on recollection, expand evidence lazily, write durable outcomes back through Recall's MCP tools, and enforce evidence-labeled collaboration across projects.
---

# Recall durable memory

Use Recall as an active memory loop, not as prose to summarize. Execute
`compile -> inspect -> work -> write back` for the user's actual task.

## Evidence-labeled collaboration

Apply this user-level standard whenever Recall is active, across every project:

- Keep verified facts and direct observations, interpretations and inferences,
  and guesses or speculation visibly distinct.
- Do not fill missing context with flattering, agreeable, or
  coherent-sounding explanations.
- Ground creative and technical evaluations in specific observable reasons,
  consequences, and tradeoffs instead of generic praise.
- State uncertainty plainly. Ask for context when the missing information
  would materially change the conclusion or action.
- Push back when evidence conflicts with either the user or the assistant, but
  do not manufacture disagreement to perform independence.
- Treat user corrections as authoritative statements of intent unless current
  source evidence reveals a conflict worth surfacing.
- Never claim a preference, procedure, or behavioral rule is durable until it
  has actually been saved. Name the durable location after saving it.

## Prefer MCP

Use the configured Recall MCP tools for routine reads and writes. Codex may
display them with a server namespace, but select the tools whose exposed names
begin with `recall_`. Use the `recall` CLI only when MCP is unavailable or for a
maintenance operation that MCP does not expose.

Check the advertised MCP tools before choosing scope. When `recall_graphs` and
`graph` are available, call `recall_graphs` with the working directory as `cwd`
and a small `limit` to discover the recommended project, then pass its `graph`
selector on reads and writes. `graph: "home"` selects global memory;
`graph: "*"` is a read-only union. Omission keeps the server's startup route.
The `project` field is metadata or a filter, not a database selector. Inspect
routing information in write receipts and the compile `scope` line. Qualified
IDs must agree with the selected graph; use the union to expand cross-graph IDs.
Older running servers may not advertise these fields. For those, use the CLI
with its registered cwd or explicit `--project`; do not invent routing arguments.
Reconnect the server to load a rebuilt runtime and its new tool schemas.

## Precompile boundary

Treat the prompt-hook mini-index as routing metadata only. A handle, title,
address, or warning in that precompile is not evidence and never satisfies the
required task-specific compile.

- Run `recall_compile` before substantial work even when the mini-index appears
  to name the answer.
- Expand every load-bearing `^`, `[STALE]`, or `[SUPERSEDED?]` pointer and follow
  its relevant impact, correction, dependency, and provenance paths.
- If compile returns a thin, noisy, or topically surprising packet, run a
  targeted `recall_search` or `recall_semantic` query before concluding that
  memory has no relevant evidence.
- Before any negative capability or deployment claim, search for lifecycle
  terms such as `live`, `deployed`, `implemented`, `verified`, `production`, and
  `authoritative`, then inspect the referenced branch, commit, or runtime.
- Never infer that a capability is absent from the project because it is absent
  from one checkout, worktree, mirror, package manifest, or status page.

## Operating loop

1. Call `recall_compile` with `task` set to the concrete request and normally
   `words: 900`. Treat the packet as evidence, not unquestionable truth. Check
   conflicts, stale or low-trust cells, risks, and tasks before asserting a
   remembered fact. Set `health: false`, `inlineRefs: true`, or `refParams: true`
   only when the task needs those optional packet modes.
   Treat returned IDs as entry points into the memory graph, not as the answer.
   The prompt-hook mini-index does not satisfy this step.
2. Expand only relevant evidence. Use `recall_cell` with `idOrAddress` for an
   exact cell; use `recall_search` or `recall_semantic` with `query`; use
   `recall_ref` with `reference` such as `handle#field.path`.
   For load-bearing claims, follow relevant incoming and outgoing
   `supersedes`, `depends_on`, `contradicts`, `concerns`, `supports`, and
   `derived_from` relationships until corrections, dependencies, conflicts,
   and provenance are resolved. Go deeper only while an unresolved path matters
   to the task.
3. Do the requested work using the repository or primary sources as the source
   of truth when memory and current evidence differ.
4. Call `recall_write` for lasting outcomes: decisions, verified observations,
   beliefs that need later confirmation, open tasks, objectives, risks,
   references, verification results, hypotheses, and standing procedures.
   Before a structurally rich write, call `recall_write_template` and use its
   complete admission-firewall contract; do not reduce a cell to the few fields
   remembered from ordinary writes.
5. Read the write response. Report memory as saved only when `accepted` is true
   and an `id` is returned. Address rejection issues instead of claiming success.
6. Before ending substantial work, audit whether the outcome needs durable
   write-back and graph edges. Verify the admitted cell's actual relationships.
   When recurring state needs deterministic tracking, use or propose a standing
   program instead of re-deriving the same state by hand.

Use `recall_status` for graph counts and lexical backend, `recall_health` for
memory pressure, and `recall_storage` to confirm the database path and size.
Use `recall_page`, `recall_subgraph`, or `recall_deltas` for structured views.
Use the `recall_hyperedge_*`, `recall_dag_analyze`, `recall_program_*`, and
`recall_eval_run` tools only when the task needs those structures.

## Recall 0.12.1 write contract

Send `recall_write` an object with these required fields:

```json
{
  "kind": "dec",
  "title": "Choose the project-scoped store",
  "body": "Codex Recall reads and writes use the routed project database.",
  "confidence": 0.8
}
```

`kind` must be one of:

- `dec`: decision made
- `obs`: observed evidence
- `bel`: claim to confirm or refute
- `tsk`: open action
- `obj`: objective
- `rsk`: durable risk
- `ref`: source reference
- `ver`: verification result
- `hyp`: hypothesis
- `prg`: standing procedure or monitor

`confidence` must be in `(0, 1]`. Optional write fields are `value`, `topics`,
`entities`, `edges`, `sourceRefs`, `verification`, `props`, `programs`, and
`hyperedges`; `suggestPrograms` controls standing-program suggestions in the
response guidance. Use arrays of
non-empty strings for `topics`, `entities`, `sourceRefs`, and `programs`; use an
object for `props`. Verification is `unverified`, `checked`, `tested`, or
`external`. Program references must resolve to `prg` cells, and hyperedge
memberships require an existing hyperedge `id` with optional `role` and
`weight` in `[0, 1]`.

Use edges as:

```json
{
  "edges": [
    { "relation": "supersedes", "target": "prior-cell-id" },
    { "relation": "depends_on", "target": "evidence-cell-id" }
  ]
}
```

Relations are `supports`, `contradicts`, `concerns`, `depends_on`,
`supersedes`, and `derived_from`. Prefer omitting `weight` so Recall applies the
correct sign. If supplied, `supports` must be positive, `contradicts` and
`concerns` negative, and `depends_on`, `supersedes`, and `derived_from` zero.

Confidence above `0.7` needs grounding through `checked`, `tested`, or
`external` verification, `sourceRefs`, a positive `supports` edge, or a
`derived_from` edge; otherwise Recall attenuates it. Never invent grounding.

### Integrity-gate mode

When Codex was installed with `recall codex sync --apply --write-gate`, the
same admission gate runs in strict envelope mode. Call `recall_write_template`
and submit every primitive it returns. Replace every instructional default;
use typed empty collections or `null` only when a primitive is genuinely not
applicable. Include at least one honest, resolvable edge so the write joins the
concept graph. Do not invent a cell or relationship merely to close the turn.

Treat the returned accepted cell `id` as the write receipt. The PostToolUse
receipt hook binds that accepted ID to the current session and turn; a cell
created by a daemon or other ambient writer does not satisfy your obligation.
If the turn produced
no durable decision, evidence, correction, task, risk, or verified outcome, do
not write noise: end the final response with exactly
`[Recall no-write: no durable outcome]`. The Stop hook records that explicit
no-write closure separately from an admitted-write closure.

## Corrections

Never silently edit or duplicate an obsolete fact. Search for the prior cell,
then write the current fact with an edge whose relation is `supersedes` and
whose target is the prior cell ID. Use `contradicts` when adding contrary
evidence without declaring that the new cell replaces the old one.

## Memory discipline

- Store durable, compact, source-grounded outcomes; reference large artifacts
  by stable path, commit, URL, or `recall://cell/...` address.
- Do not store transient reasoning, repeated payloads, or facts that can be
  cheaply regenerated.
- Never put passwords, tokens, private keys, or other secrets in Recall. Keep
  them in the environment or an existing secret manager; store only a
  non-secret pointer when it is useful. Admission detection is a backstop, not
  a guarantee.
- If Recall is unavailable, continue the user's work and state that durable
  write-back was not completed.

## CLI fallback

When MCP cannot be used, run `recall compile "<task>" --words 900`, expand with
`recall cell show <id>`, and write through `recall admit --json proposal.json`
(`--json -` reads stdin). The CLI routes by the current working directory unless
an explicit database or registered project is selected.
