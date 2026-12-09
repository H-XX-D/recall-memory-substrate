# Projects, worktrees and team memory

How Recall keeps one graph per project across every session, git worktree and
teammate, and where the home graph fits in. Flag-level detail is in
[cli.md](cli.md) (Projects, Team memory through git) and [mcp.md](mcp.md)
(`recall_graphs`, `recall_compile`).

## One graph per project

A project is a registered folder with its own SQLite graph under the Recall
home (`~/.recall/db/<slug>.sqlite3`, or `RECALL_HOME/db/`). Every command, hook
and MCP server started inside that folder reads and writes the same graph.
Anything outside a registered folder uses the home graph.

You rarely register by hand. The MCP server and the SessionStart hook register
an uncovered session folder on first use, as the repository's top level when
the folder is inside git. Check where you are before trusting a write:

```sh
recall where              # scope, slug and database for this folder
recall project ensure     # register this folder now if nothing covers it
recall project list       # every registered project
```

An MCP server picks its graph once, when it starts. After you register a
project or upgrade Recall, reconnect the MCP server in sessions that were
already running.

## Git worktrees

Parallel agent sessions often run in `git worktree add` folders. A linked
worktree is never a project of its own: it routes to the same place in its
repository's main working tree, wherever the worktree folder lives, so every
session on a repository shares one graph. This needs git 2.31 or later.

If an earlier release gave worktrees their own graphs, fold them back in:

```sh
recall project consolidate            # dry run: shows what would move
recall project consolidate --apply    # merge, unregister, archive the old files
```

Ids, provenance and edges are kept; the old databases are moved to
`RECALL_HOME/archive/` after a backup, never deleted.

## Team memory

A repository's memory can live in the repository itself, on the hidden ref
`refs/recall/memory`: one JSON file per cell, never in the working tree,
branches or pull-request diffs. The local graph is an index of that ref.

One person opts the repository in, once:

```sh
recall git init     # installs the pre-push hook and pulls any memory already there
git push            # memory now travels with every push
```

Teammates need no setup beyond Recall itself. When a session starts in a clone
whose remote carries the ref, Recall installs the hook and merges the team's
memory. Run `recall git auto` to do the same by hand, and `recall git pull` at
any time for the latest. The hook lives in the repository's shared hooks
folder, so pushes from worktrees send memory too.

If the repository already has a pre-push hook (git-lfs installs one), `recall
git init` keeps it: the old hook moves to `pre-push.recall-chained` and still
runs first with the same arguments, and if it fails the push stops as before.

What travels: authored content (title, body, kind, tags, edges, status,
provenance, stated confidence). What stays on your machine: cells marked
`sensitivity: "secret"`, text that looks like a credential or personal data,
cells with `props.localOnly: true`, memory-health and eval-run snapshots
(each clone computes its own), and locally computed scores, hyperedges, DAG
overlays, semantic vectors and run ledgers. Anything in the first group is
lost if you delete the local graph; everything shared comes back with `recall
git pull`.

Snapshots that an older Recall published are skipped on pull and dropped from
the ref by the next `recall git push`. They stay in the ref's history, which
is never rewritten.

Set `RECALL_GIT_SYNC_AUTO=0` to turn off the session-start sync.

## Home fallback

The home graph holds memory that belongs to no single project. In a project
folder, `recall compile` and MCP `recall_compile` answer from the project graph
first. Only when it has nothing relevant do they borrow home cells tagged with
the project, then the whole home graph, and every borrowed line is labelled
`[graph:home]`. Expand one from the project folder with:

```sh
recall cell show home:<key>
```

Turn the fallback off with `--no-home-fallback`, `homeFallback: false` on the
MCP tool, or `RECALL_HOME_FALLBACK=0`.

To move a project's home cells into its own graph for good:

```sh
recall project import-home <slug>           # dry run
recall project import-home <slug> --apply
```
