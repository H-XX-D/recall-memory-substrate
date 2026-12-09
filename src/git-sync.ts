// Team memory through git.
//
// A repository's project graph is stored as git objects under the hidden ref
// refs/recall/memory: one canonical JSON file per shared cell plus a small
// manifest. The ref travels with the repository (pushed to the same remote as
// the code) but never appears in branches, checkouts or pull-request diffs.
//
// Only authored content is shared. Scores each machine recomputes (effective
// confidence, currency, salience) and the local project slug stay local, so
// maintenance ticks never churn the ref. Secret cells, cells whose text looks
// like a credential or personal data, and cells marked props.localOnly never
// leave the machine.
//
// Clones converge through mergeShared, which is commutative, associative and
// idempotent: authored fields come from the newer edit, edges are a union,
// and status only moves forward (active < superseded < annexed).
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isGraphSnapshot } from "./consolidate.js";
import { screenFindings } from "./firewall.js";
import type { Cell, Edge, Scores, Store, WriteProposal } from "./types.js";

export const MEMORY_REF = "refs/recall/memory";
export const GIT_SYNC_SCHEMA = "recall.git.v1";
const MANIFEST_PATH = "recall.json";
const MANIFEST = JSON.stringify({ schema: GIT_SYNC_SCHEMA, layout: "cells/<key[0:2]>/<key>.json" }, null, 2) + "\n";
const HOOK_MARKER = "# recall-git-sync: managed by `recall git init`";

type LocalScore = "effective" | "currency" | "salienceSeed" | "salience";
const LOCAL_SCORES: readonly LocalScore[] = ["effective", "currency", "salienceSeed", "salience"];

export type SharedCell = Omit<Cell, "scores" | "scope" | "lastSalientAt"> & {
  scores: Omit<Scores, LocalScore>;
  scope: { tenant: string };
};

// ---------- canonical form ----------

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

const edgeKey = (e: Edge) => `${e.relation}\u0000${e.target}`;

function sortedEdges(edges: Edge[]): Edge[] {
  return [...edges].sort((a, b) => (edgeKey(a) < edgeKey(b) ? -1 : edgeKey(a) > edgeKey(b) ? 1 : 0));
}

// ---------- projection and privacy ----------

export function toShared(cell: Cell): SharedCell {
  const { scores, scope, lastSalientAt: _salient, ...rest } = cell;
  const sharedScores: Record<string, number> = { ...scores };
  for (const k of LOCAL_SCORES) delete sharedScores[k];
  const shared = {
    ...rest,
    edgesOut: sortedEdges(cell.edgesOut),
    scores: sharedScores,
    scope: { tenant: scope.tenant },
  };
  return sortKeys(shared) as SharedCell;
}

export function fromShared(shared: SharedCell, local: Cell | undefined, project: string): Cell {
  const conf = shared.scores.conf;
  const seedEffective = Math.min(1, Math.max(0, conf * shared.scores.actorCalibration));
  const scores: Scores = {
    ...shared.scores,
    effective: local?.scores.effective ?? seedEffective,
    currency: local?.scores.currency ?? shared.scores.currencyC0,
    salienceSeed: local?.scores.salienceSeed ?? 0.5,
    salience: local?.scores.salience ?? 0.5,
  };
  const cell: Cell = { ...(shared as unknown as Cell), scores, scope: { project, tenant: shared.scope.tenant } };
  if (local?.lastSalientAt) cell.lastSalientAt = local.lastSalientAt;
  else delete cell.lastSalientAt;
  return cell;
}

export function shareDecision(cell: Cell): { share: boolean; reason?: string } {
  if (cell.policy.sensitivity === "secret") return { share: false, reason: "sensitivity secret" };
  if (cell.props?.localOnly === true) return { share: false, reason: "props.localOnly" };
  // Memory-health and eval-run snapshots describe the graph and machine that
  // computed them, not the project, so each clone keeps its own.
  if (isGraphSnapshot(cell)) return { share: false, reason: "per-graph health or eval snapshot" };
  const probe: WriteProposal = {
    kind: cell.kind,
    title: cell.title,
    body: [cell.body, cell.props && Object.keys(cell.props).length ? JSON.stringify(cell.props) : ""].join("\n"),
    confidence: cell.scores.conf,
    owner: cell.owner,
    summary: cell.summary,
    topics: cell.tags.topics,
    entities: cell.tags.entities,
    lifecycle: cell.tags.lifecycle,
    quality: cell.tags.quality,
    subject: cell.tags.subject,
    sourceRefs: cell.sourceRefs,
    // Screen as if public so personal data is detected, not only credentials.
    sensitivity: "public",
  } as WriteProposal;
  const findings = screenFindings(probe);
  if (findings.secrets.length > 0) return { share: false, reason: `credential-like text: ${findings.secrets[0]!.message}` };
  if (findings.publicData.length > 0) return { share: false, reason: `personal data: ${findings.publicData[0]!.message}` };
  return { share: true };
}

// ---------- merge ----------

const STATUS_RANK: Record<Cell["status"], number> = { active: 0, superseded: 1, annexed: 2 };

function authored(cell: SharedCell): string {
  const { edgesOut: _e, status: _s, ...rest } = cell;
  return canonicalJson(rest);
}

/** Merge two versions of the same cell. Commutative, associative, idempotent. */
export function mergeShared(a: SharedCell, b: SharedCell): SharedCell {
  if (a.key !== b.key) throw new Error(`cannot merge different cells ${a.key} and ${b.key}`);
  const aa = authored(a), ab = authored(b);
  const aWins = a.updatedAt !== b.updatedAt ? a.updatedAt > b.updatedAt : aa >= ab;
  const winner = aWins ? a : b;
  const edges = new Map<string, Edge>();
  for (const e of [...a.edgesOut, ...b.edgesOut]) {
    const k = edgeKey(e);
    const prev = edges.get(k);
    // Conflicting values for one edge resolve by value, not by which side won,
    // so the result does not depend on merge order.
    if (!prev || canonicalJson(e) > canonicalJson(prev)) edges.set(k, e);
  }
  const status = STATUS_RANK[a.status] >= STATUS_RANK[b.status] ? a.status : b.status;
  return sortKeys({ ...winner, edgesOut: sortedEdges([...edges.values()]), status }) as SharedCell;
}

// ---------- git plumbing ----------

export class GitSyncError extends Error {}

interface GitOptions {
  input?: string;
  env?: NodeJS.ProcessEnv;
  allowFail?: boolean;
  timeout?: number;
}

function git(repo: string, args: string[], opts: GitOptions = {}): SpawnSyncReturns<string> {
  const r = spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    input: opts.input,
    env: { ...process.env, ...opts.env, RECALL_GIT_SYNC: "1" },
    maxBuffer: 1 << 30,
    timeout: opts.timeout ?? 120_000,
  });
  if (r.error) throw new GitSyncError(`git ${args[0]}: ${r.error.message}`);
  if (r.status !== 0 && !opts.allowFail) {
    throw new GitSyncError(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return r;
}

export function repoTopLevel(cwd: string): string | null {
  try {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 5000 });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

function revParse(repo: string, ref: string): string | null {
  const r = git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

export function remoteTrackingRef(remote: string): string {
  return `refs/recall/remotes/${remote.replace(/[^A-Za-z0-9._-]/g, "_")}/memory`;
}

function objectFormat(repo: string): "sha1" | "sha256" {
  const r = git(repo, ["rev-parse", "--show-object-format"], { allowFail: true });
  return r.status === 0 && r.stdout.trim() === "sha256" ? "sha256" : "sha1";
}

function blobId(content: string, format: "sha1" | "sha256"): string {
  const bytes = Buffer.from(content, "utf8");
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function treeEntries(repo: string, commit: string): Map<string, string> {
  const out = git(repo, ["ls-tree", "-r", "-z", commit]).stdout;
  const map = new Map<string, string>();
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [, , id] = entry.slice(0, tab).split(" ");
    map.set(entry.slice(tab + 1), id!);
  }
  return map;
}

function readBlobs(repo: string, ids: string[]): Map<string, string> {
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const r = spawnSync("git", ["cat-file", "--batch"], { cwd: repo, input: ids.join("\n") + "\n", maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new GitSyncError(`git cat-file failed: ${r.stderr?.toString()}`);
  const buf = r.stdout as Buffer;
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const [id, type, size] = buf.subarray(pos, nl).toString("utf8").split(" ");
    if (type === "missing") throw new GitSyncError(`missing object ${id}`);
    const len = Number(size);
    map.set(id!, buf.subarray(nl + 1, nl + 1 + len).toString("utf8"));
    pos = nl + 1 + len + 1;
  }
  return map;
}

function readSharedCells(repo: string, commit: string): SharedCell[] {
  const entries = [...treeEntries(repo, commit)].filter(([path]) => path.startsWith("cells/") && path.endsWith(".json"));
  const blobs = readBlobs(repo, [...new Set(entries.map(([, id]) => id))]);
  const cells: SharedCell[] = [];
  for (const [path, id] of entries) {
    try {
      const cell = JSON.parse(blobs.get(id) ?? "") as SharedCell;
      if (cell && typeof cell.key === "string" && path.endsWith(`/${cell.key}.json`)) cells.push(cell);
    } catch {
      // A malformed file from another clone is skipped, never fatal.
    }
  }
  return cells;
}

function committerIdent(repo: string): string {
  const r = git(repo, ["var", "GIT_COMMITTER_IDENT"], { allowFail: true });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  return `Recall <recall@localhost> ${Math.floor(Date.now() / 1000)} +0000`;
}

function isAncestor(repo: string, a: string, b: string): boolean {
  return git(repo, ["merge-base", "--is-ancestor", a, b], { allowFail: true }).status === 0;
}

// ---------- export / import ----------

export function exportFiles(store: Store): { files: Map<string, string>; shared: number; withheld: number } {
  const all = store.all();
  const keep = all.filter(cell => shareDecision(cell).share);
  const keys = new Set(keep.map(c => c.key));
  const files = new Map<string, string>([[MANIFEST_PATH, MANIFEST]]);
  for (const cell of keep) {
    const shared = toShared({ ...cell, edgesOut: cell.edgesOut.filter(e => keys.has(e.target)) });
    files.set(`cells/${cell.key.slice(0, 2)}/${cell.key}.json`, JSON.stringify(shared, null, 2) + "\n");
  }
  return { files, shared: keep.length, withheld: all.length - keep.length };
}

export interface MergeSummary {
  imported: number;
  updated: number;
  unchanged: number;
  /** Incoming cells that are never shared (snapshots an older Recall published). */
  skipped: number;
}

export function mergeIntoStore(store: Store, remote: SharedCell[], project: string): MergeSummary {
  const summary: MergeSummary = { imported: 0, updated: 0, unchanged: 0, skipped: 0 };
  for (const incoming of remote) {
    if (isGraphSnapshot(incoming)) {
      summary.skipped += 1;
      continue;
    }
    const local = store.get(incoming.key);
    if (!local) {
      store.put(fromShared(incoming, undefined, project));
      summary.imported += 1;
      continue;
    }
    if (!shareDecision(local).share) {
      summary.unchanged += 1; // never overwrite a cell this machine withholds
      continue;
    }
    const mine = toShared(local);
    const merged = mergeShared(mine, incoming);
    if (canonicalJson(merged) === canonicalJson(mine)) {
      summary.unchanged += 1;
      continue;
    }
    store.put(fromShared(merged, local, project));
    summary.updated += 1;
  }
  return summary;
}

// ---------- pull / push ----------

export interface SyncOptions {
  repo: string;
  remote?: string;
  project: string;
  now?: string;
}

export interface PullReport extends MergeSummary {
  remote: string;
  remoteHasMemory: boolean;
  remoteTip: string | null;
}

export function gitPull(store: Store, opts: SyncOptions): PullReport {
  const remote = opts.remote ?? "origin";
  const tracking = remoteTrackingRef(remote);
  const fetch = git(opts.repo, ["fetch", "--quiet", "--no-tags", remote, `+${MEMORY_REF}:${tracking}`], { allowFail: true });
  if (fetch.status !== 0) {
    const err = (fetch.stderr || "").toLowerCase();
    if (err.includes("couldn't find remote ref") || err.includes("could not find remote ref")) {
      return { remote, remoteHasMemory: false, remoteTip: null, imported: 0, updated: 0, unchanged: 0, skipped: 0 };
    }
    throw new GitSyncError(`git fetch ${remote} failed: ${fetch.stderr.trim()}`);
  }
  const remoteTip = revParse(opts.repo, tracking);
  if (!remoteTip) return { remote, remoteHasMemory: false, remoteTip: null, imported: 0, updated: 0, unchanged: 0, skipped: 0 };
  const summary = mergeIntoStore(store, readSharedCells(opts.repo, remoteTip), opts.project);
  return { remote, remoteHasMemory: true, remoteTip, ...summary };
}

export interface PushReport {
  remote: string;
  pull: PullReport;
  committed: boolean;
  commit: string | null;
  pushed: boolean;
  shared: number;
  withheld: number;
  attempts: number;
}

function codeContext(repo: string): string {
  const branch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true }).stdout.trim();
  const head = git(repo, ["rev-parse", "--short", "HEAD"], { allowFail: true }).stdout.trim();
  return head ? `${branch || "HEAD"}@${head}` : "no commits";
}

function writeCommit(repo: string, files: Map<string, string>, parents: string[], message: string): string {
  const data = (text: string) => `data ${Buffer.byteLength(text, "utf8")}\n${text}\n`;
  const tmpRef = "refs/recall/tmp-commit";
  git(repo, ["update-ref", "-d", tmpRef], { allowFail: true });
  let stream = `commit ${tmpRef}\ncommitter ${committerIdent(repo)}\n${data(message)}`;
  if (parents[0]) stream += `from ${parents[0]}\n`;
  for (const p of parents.slice(1)) stream += `merge ${p}\n`;
  stream += "deleteall\n";
  for (const path of [...files.keys()].sort()) stream += `M 100644 inline ${path}\n${data(files.get(path)!)}`;
  stream += "\ndone\n";
  git(repo, ["fast-import", "--quiet", "--done"], { input: stream });
  const commit = revParse(repo, tmpRef);
  git(repo, ["update-ref", "-d", tmpRef], { allowFail: true });
  if (!commit) throw new GitSyncError("fast-import produced no commit");
  return commit;
}

export function gitPush(store: Store, opts: SyncOptions): PushReport {
  const remote = opts.remote ?? "origin";
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const pull = gitPull(store, opts);
    const { files, shared, withheld } = exportFiles(store);
    const localTip = revParse(opts.repo, MEMORY_REF);
    let parents = [localTip, pull.remoteTip].filter((p): p is string => Boolean(p));
    parents = [...new Set(parents)];
    if (parents.length === 2) {
      if (isAncestor(opts.repo, parents[1]!, parents[0]!)) parents = [parents[0]!];
      else if (isAncestor(opts.repo, parents[0]!, parents[1]!)) parents = [parents[1]!];
    }
    let tip: string;
    let committed = false;
    const format = objectFormat(opts.repo);
    const unchanged =
      parents.length === 1 &&
      (() => {
        const have = treeEntries(opts.repo, parents[0]!);
        if (have.size !== files.size) return false;
        for (const [path, content] of files) if (have.get(path) !== blobId(content, format)) return false;
        return true;
      })();
    if (unchanged) {
      tip = parents[0]!;
    } else {
      const message = `recall: ${shared} shared cells from ${codeContext(opts.repo)}\n\nRecall-Schema: ${GIT_SYNC_SCHEMA}\n`;
      tip = writeCommit(opts.repo, files, parents, message);
      committed = true;
    }
    if (tip !== localTip) git(opts.repo, ["update-ref", MEMORY_REF, tip]);
    if (tip === pull.remoteTip) {
      return { remote, pull, committed, commit: committed ? tip : null, pushed: false, shared, withheld, attempts };
    }
    const push = git(opts.repo, ["push", "--quiet", "--no-verify", remote, `${MEMORY_REF}:${MEMORY_REF}`], { allowFail: true });
    if (push.status === 0) {
      git(opts.repo, ["update-ref", remoteTrackingRef(remote), tip]);
      return { remote, pull, committed, commit: committed ? tip : null, pushed: true, shared, withheld, attempts };
    }
    const rejected = /rejected|non-fast-forward|fetch first|stale info/i.test(push.stderr);
    if (!rejected || attempts >= 3) throw new GitSyncError(`git push ${remote} failed: ${push.stderr.trim()}`);
    // A teammate pushed in between: pull their memory and try again.
  }
}

// ---------- hook install ----------

/** Where a pre-push hook that Recall did not write is kept once Recall chains to it. */
export const CHAINED_HOOK = "pre-push.recall-chained";

export function hookScript(): string {
  return [
    "#!/bin/sh",
    HOOK_MARKER,
    "# Sends this repository's Recall memory (refs/recall/memory) along with every",
    "# git push. Never blocks the push; run `recall git push` to see failures.",
    `# A pre-push hook that was here before Recall is kept as ${CHAINED_HOOK}.`,
    "# It runs first, with the same arguments and input, and its exit status",
    "# still decides whether the push goes ahead.",
    `chained="$(dirname "$0")/${CHAINED_HOOK}"`,
    'if [ -x "$chained" ]; then',
    '  "$chained" "$@" || exit $?',
    "fi",
    '[ "$RECALL_GIT_SYNC" = "1" ] && exit 0',
    "command -v recall >/dev/null 2>&1 || exit 0",
    'recall git push --remote "$1" >/dev/null 2>&1 </dev/null || echo "recall: memory sync skipped; run recall git push for details" >&2',
    "exit 0",
    "",
  ].join("\n");
}

/**
 * installed: no pre-push hook was there. chained: a hook Recall did not write
 * was moved to CHAINED_HOOK and runs first. updated / current: Recall's hook
 * was there. foreign-hook: a hook Recall did not write is there and the
 * chained slot already holds a different one, so nothing was touched.
 */
export type HookStatus = "installed" | "chained" | "updated" | "current" | "foreign-hook";

export function installPrePushHook(repo: string): { status: HookStatus; path: string; chained?: string } {
  const raw = git(repo, ["rev-parse", "--git-path", "hooks"]).stdout.trim();
  const dir = isAbsolute(raw) ? raw : join(repo, raw);
  const path = join(dir, "pre-push");
  const chainedPath = join(dir, CHAINED_HOOK);
  const script = hookScript();
  const write = () => {
    writeFileSync(path, script, { mode: 0o755 });
    chmodSync(path, 0o755);
  };
  const chained = existsSync(chainedPath) ? { chained: chainedPath } : {};
  if (existsSync(path)) {
    const current = readFileSync(path, "utf8");
    if (!current.includes(HOOK_MARKER)) {
      if (existsSync(chainedPath)) {
        // The tool that owns the chained hook wrote the same hook again over
        // Recall's (git lfs update --force does): it is already kept, so
        // drop the copy. A different hook is never overwritten.
        if (readFileSync(chainedPath, "utf8") !== current) return { status: "foreign-hook", path, ...chained };
        rmSync(path);
      } else {
        renameSync(path, chainedPath);
      }
      write();
      return { status: "chained", path, chained: chainedPath };
    }
    if (current === script) return { status: "current", path, ...chained };
    rmSync(path);
    write();
    return { status: "updated", path, ...chained };
  }
  mkdirSync(dirname(path), { recursive: true });
  write();
  return { status: "installed", path, ...chained };
}

export function hookInstalled(repo: string): boolean {
  const raw = git(repo, ["rev-parse", "--git-path", "hooks"], { allowFail: true }).stdout.trim();
  if (!raw) return false;
  const path = join(isAbsolute(raw) ? raw : join(repo, raw), "pre-push");
  return existsSync(path) && readFileSync(path, "utf8").includes(HOOK_MARKER);
}

export function hasRemote(repo: string, remote: string): boolean {
  return git(repo, ["remote", "get-url", remote], { allowFail: true }).status === 0;
}

export function localMemoryTip(repo: string): string | null {
  return revParse(repo, MEMORY_REF);
}
