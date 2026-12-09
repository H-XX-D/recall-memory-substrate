// R5 routing: deterministic residency for home/project SQLite locals.
//
// Two distinct files live under RECALL_HOME/db: home.sqlite3 is the default
// writable local (the home graph's own store), and registry.sqlite3 holds
// only the projects table. They used to be one file, which meant a corrupt
// home store also blinded listProjects to every registered project; the
// split keeps the registry readable no matter what happens to home's graph.
// A registered project gets a central DB under RECALL_HOME/db, and cwd
// routing chooses the deepest registered ancestor unless RECALL_DB
// explicitly overrides.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export interface ProjectRecord {
  slug: string;
  rootPath: string;
  dbPath: string;
  description: string | null;
  createdAt: string;
}

export type RoutingScope = "explicit" | "project" | "home";

export interface RoutedDb {
  scope: RoutingScope;
  dbPath: string;
  reason: string;
  project?: ProjectRecord;
}

interface ProjectRow {
  slug: string;
  root_path: string;
  db_path: string;
  description: string | null;
  created_at: string;
}

const PROJECTS_DDL = `CREATE TABLE IF NOT EXISTS projects (
  root_path TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  db_path TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at TEXT NOT NULL
)`;

export function recallHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RECALL_HOME?.trim();
  return override ? override : join(homedir(), ".recall");
}

export function homeDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(recallHomeDir(env), "db", "home.sqlite3");
}

export function registryDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(recallHomeDir(env), "db", "registry.sqlite3");
}

export function globalDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return homeDbPath(env);
}

// home.sqlite3 and registry.sqlite3 are claimed by the router itself, so a
// project slugged "home" or "registry" gets a project- prefixed filename.
const RESERVED_DB_FILENAMES = new Set(["home", "registry"]);

export function projectDbPath(slug: string, env: NodeJS.ProcessEnv = process.env): string {
  const normalized = slugify(slug);
  const filename = RESERVED_DB_FILENAMES.has(normalized) ? `project-${normalized}` : normalized;
  return join(recallHomeDir(env), "db", `${filename}.sqlite3`);
}

export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "project";
}

export function registerProject(
  input: { slug?: string; root: string; dbPath?: string; description?: string },
  nowIso = new Date().toISOString(),
  registryDb = registryDbPath(),
): ProjectRecord {
  // A linked worktree is never a project of its own: its root maps to the
  // same place in the main working tree.
  const rootPath = canonicalPath(projectRouteDir(input.root));
  mkdirSync(dirname(registryDb), { recursive: true });
  migrateLegacyRegistry(registryDb);
  const db = new DatabaseSync(registryDb);
  try {
    ensureProjectsTable(db);
    const existing = getProjectByRoot(db, rootPath);
    if (existing) {
      const description = input.description ?? existing.description;
      db.prepare("UPDATE projects SET description = ? WHERE root_path = ?").run(description, rootPath);
      return { ...existing, description };
    }

    const baseSlug = slugify(input.slug ?? basename(rootPath) ?? "project");
    const slug = uniqueSlug(db, baseSlug, rootPath);
    const filename = RESERVED_DB_FILENAMES.has(slug) ? `project-${slug}` : slug;
    const dbPath = input.dbPath ? resolve(input.dbPath) : join(dirname(registryDb), `${filename}.sqlite3`);
    db.prepare(
      "INSERT INTO projects(root_path, slug, db_path, description, created_at) VALUES(?,?,?,?,?)",
    ).run(rootPath, slug, dbPath, input.description ?? null, nowIso);
    return { slug, rootPath, dbPath, description: input.description ?? null, createdAt: nowIso };
  } finally {
    db.close();
  }
}

export function listProjects(registryDb = registryDbPath()): ProjectRecord[] {
  try {
    migrateLegacyRegistry(registryDb);
    const db = new DatabaseSync(registryDb, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT slug, root_path, db_path, description, created_at FROM projects ORDER BY created_at, slug",
        )
        .all() as unknown as ProjectRow[];
      return rows.map(rowToRecord);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export function loadRegistry(registryDb = registryDbPath()): Map<string, ProjectRecord> {
  const byRoot = new Map<string, ProjectRecord>();
  for (const project of listProjects(registryDb)) {
    byRoot.set(canonicalPath(project.rootPath), project);
  }
  return byRoot;
}

export function resolveDbForSlug(slug: string, registryDb = registryDbPath()): string | null {
  try {
    migrateLegacyRegistry(registryDb);
    const db = new DatabaseSync(registryDb, { readOnly: true });
    try {
      const row = db.prepare("SELECT db_path FROM projects WHERE slug = ?").get(slug) as
        | { db_path: string }
        | undefined;
      return row?.db_path ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function resolveDbForCwd(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  registryDb = registryDbPath(env),
  homeDb = homeDbPath(env),
): string {
  return whereProject(cwd, env, registryDb, homeDb).dbPath;
}

export function whereProject(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  registryDb = registryDbPath(env),
  homeDb = homeDbPath(env),
): RoutedDb {
  const explicit = env.RECALL_DB?.trim();
  if (explicit) {
    return { scope: "explicit", dbPath: explicit, reason: "RECALL_DB env override" };
  }

  const project = findProjectForCwd(projectRouteDir(cwd), listProjects(registryDb));
  if (project) {
    return {
      scope: "project",
      dbPath: project.dbPath,
      reason: `project root ${project.rootPath}`,
      project,
    };
  }

  return { scope: "home", dbPath: homeDb, reason: "no registered project ancestor" };
}

export interface EnsuredRoute extends RoutedDb {
  /** True only when this call created the project registration. */
  autoRegistered: boolean;
}

/**
 * Why a folder must not become an automatic project, or null when it may.
 * Routing picks the deepest registered ancestor, so registering home, one of
 * its ancestors, a volume root, a temp root or Recall's own home would pull
 * every unrelated folder beneath it into one graph.
 */
export function autoProjectExclusion(dir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.RECALL_AUTO_PROJECT?.trim() === "0") return "auto projects disabled";
  const target = canonicalPath(dir);
  if (parse(target).root === target) return "filesystem root";
  if (/^\/Volumes\/[^/]+$/.test(target)) return "volume root";
  const tempRoots = new Set([tmpdir(), "/tmp", "/private/tmp"].map(canonicalPath));
  if (tempRoots.has(target)) return "temp root";
  const home = canonicalPath(env.HOME?.trim() || homedir());
  if (target === home) return "home folder";
  if (isWithin(home, target)) return "ancestor of home folder";
  const recallHome = canonicalPath(recallHomeDir(env));
  if (target === recallHome || isWithin(target, recallHome)) return "inside Recall home";
  try {
    if (!statSync(target).isDirectory()) return "not a directory";
  } catch {
    return "not a directory";
  }
  return null;
}

/** The top of the git work tree containing dir, or null outside one. */
export function gitTopLevel(dir: string): string | null {
  try {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", timeout: 5000 });
    const top = r.status === 0 ? r.stdout.trim() : "";
    return top ? canonicalPath(top) : null;
  } catch {
    return null;
  }
}

/**
 * Route a session folder, registering it as a project when nothing covers it.
 * Precedence: RECALL_DB, then the deepest registered ancestor, then a new
 * registration (the main working tree's top level when the folder is inside
 * a repository, so a linked worktree joins its repository's project, else the
 * folder itself), then home when the candidate is excluded.
 */
export function ensureProjectForCwd(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  registryDb = registryDbPath(env),
  homeDb = homeDbPath(env),
  nowIso = new Date().toISOString(),
): EnsuredRoute {
  const existing = whereProject(cwd, env, registryDb, homeDb);
  if (existing.scope !== "home") return { ...existing, autoRegistered: false };
  const candidate = projectCandidateRoot(cwd);
  const excluded = autoProjectExclusion(candidate, env);
  if (excluded) return { ...existing, reason: `${existing.reason}; not auto-registered: ${excluded}`, autoRegistered: false };
  const project = registerProject({ root: candidate }, nowIso, registryDb);
  return { scope: "project", dbPath: project.dbPath, reason: `auto-registered ${project.rootPath}`, project, autoRegistered: true };
}

export interface GitWorktreeInfo {
  /** Top of the working tree that contains the folder (a linked worktree's own folder). */
  top: string;
  /** Top of the main working tree (a bare repository's own folder); null if git cannot list it. */
  mainRoot: string | null;
  /** True when the folder sits in a linked worktree (git worktree add), not the main tree. */
  linked: boolean;
}

/**
 * Where a folder sits in git: its working tree's top, the main working tree's
 * top, and whether it is a linked worktree. A folder is a linked worktree only
 * when its git dir differs from the common dir; submodules and plain clones
 * are their own main tree. Null outside a repository.
 */
export function gitWorktreeInfo(dir: string): GitWorktreeInfo | null {
  try {
    const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], {
      cwd: dir, encoding: "utf8", timeout: 5000,
    });
    if (r.status !== 0) return null;
    const [topRaw, gitDir, commonDir] = r.stdout.split(/\r?\n/).map(line => line.trim());
    if (!topRaw || !gitDir || !commonDir) return null;
    const top = canonicalPath(topRaw);
    if (canonicalPath(gitDir) === canonicalPath(commonDir)) return { top, mainRoot: top, linked: false };
    // The first entry of `git worktree list` is always the main working tree
    // (for a bare repository, the bare repository folder itself).
    const list = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: dir, encoding: "utf8", timeout: 5000 });
    const first = list.status === 0 ? list.stdout.split(/\r?\n/).find(line => line.startsWith("worktree ")) : undefined;
    const mainRoot = first ? canonicalPath(first.slice("worktree ".length)) : null;
    return { top, mainRoot, linked: true };
  } catch {
    return null;
  }
}

/**
 * The folder routing should look up for cwd. Inside a linked worktree that is
 * the same relative place in the main working tree, so every session on a
 * repository shares the repository's project wherever its worktree lives.
 * Elsewhere it is cwd itself. Git is consulted only when a `.git` file (the
 * marker of a linked worktree or submodule) is the nearest git entry above
 * cwd, so ordinary folders pay one stat per ancestor and no subprocess.
 */
export function projectRouteDir(cwd: string): string {
  const dir = canonicalPath(cwd);
  if (!nearestGitEntryIsFile(dir)) return dir;
  const info = gitWorktreeInfo(dir);
  if (!info?.linked || !info.mainRoot) return dir;
  const rel = relative(info.top, dir);
  if (rel.startsWith("..") || isAbsolute(rel)) return dir;
  return rel ? join(info.mainRoot, rel) : info.mainRoot;
}

/** The root a new registration for cwd should use: the main tree's top inside git, else cwd. */
function projectCandidateRoot(cwd: string): string {
  if (!existsSync(cwd)) return cwd;
  const info = gitWorktreeInfo(cwd);
  if (!info) return cwd;
  return info.mainRoot ?? info.top;
}

function nearestGitEntryIsFile(dir: string): boolean {
  let current = dir;
  for (;;) {
    try {
      const entry = statSync(join(current, ".git"));
      return entry.isFile();
    } catch {
      // no .git here; keep walking
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function isWithin(path: string, ancestor: string): boolean {
  const prefix = ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`;
  return path.startsWith(prefix);
}

export function localGraphPaths(
  env: NodeJS.ProcessEnv = process.env,
  registryDb = registryDbPath(env),
  homeDb = homeDbPath(env),
): Array<{ graph: string; path: string }> {
  const members = [{ graph: "home", path: homeDb, root: "home" }];
  for (const project of listProjects(registryDb)) {
    members.push({ graph: project.slug, path: project.dbPath, root: project.rootPath });
  }

  const seenPath = new Set<string>();
  const seenGraph = new Set<string>();
  const out: Array<{ graph: string; path: string }> = [];
  for (const member of members) {
    const pathKey = resolve(member.path);
    if (seenPath.has(pathKey)) continue;
    seenPath.add(pathKey);

    let graph = member.graph;
    while (seenGraph.has(graph)) {
      graph = `${member.graph}-${rootHash(`${member.root}:${pathKey}`)}`;
    }
    seenGraph.add(graph);
    out.push({ graph, path: member.path });
  }
  return out;
}

export interface PruneReport {
  applied: boolean;
  pruned: ProjectRecord[];
  orphaned: ProjectRecord[];
  unreachable: ProjectRecord[];
}

// A registration is dead only when BOTH its root and its database are gone:
// nothing routes to it and it holds no memory, so removing the row loses
// nothing. Everything else is kept:
//   orphaned     root gone, database present. The memory is the asset; the
//                union still reads it. Reported so the user can re-home it.
//   unreachable  root or database sits on a volume that is not mounted.
//                Absence there proves nothing, so it is never pruned.
// Prune only ever deletes registry rows. It never deletes a database file.
export function pruneProjects(
  options: { registryDb?: string; apply?: boolean; volumesRoot?: string } = {},
): PruneReport {
  const registryDb = options.registryDb ?? registryDbPath();
  const volumesRoot = options.volumesRoot ?? "/Volumes";
  const report: PruneReport = { applied: options.apply === true, pruned: [], orphaned: [], unreachable: [] };
  for (const project of listProjects(registryDb)) {
    if (onMissingVolume(project.rootPath, volumesRoot) || onMissingVolume(project.dbPath, volumesRoot)) {
      report.unreachable.push(project);
    } else if (existsSync(project.rootPath)) {
      continue;
    } else if (existsSync(project.dbPath)) {
      report.orphaned.push(project);
    } else {
      report.pruned.push(project);
    }
  }
  if (report.applied && report.pruned.length > 0) {
    const db = new DatabaseSync(registryDb);
    try {
      const remove = db.prepare("DELETE FROM projects WHERE slug = ?");
      for (const project of report.pruned) remove.run(project.slug);
    } finally {
      db.close();
    }
  }
  return report;
}

// True when the path lives under <volumesRoot>/<name>/ and that mount point
// is absent, or when its filesystem root (a Windows drive) is absent.
function onMissingVolume(path: string, volumesRoot: string): boolean {
  const target = resolve(path);
  if (!existsSync(parse(target).root)) return true;
  for (const base of new Set([resolve(volumesRoot), canonicalPath(volumesRoot)])) {
    const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
    if (!target.startsWith(prefix)) continue;
    const volume = target.slice(prefix.length).split(sep)[0];
    if (volume && !existsSync(join(base, volume))) return true;
  }
  return false;
}

/** Union members that can actually be read: home plus every project whose database exists. */
export function readableGraphPaths(
  env: NodeJS.ProcessEnv = process.env,
  registryDb = registryDbPath(env),
  homeDb = homeDbPath(env),
): Array<{ graph: string; path: string }> {
  return localGraphPaths(env, registryDb, homeDb).filter(
    member => resolve(member.path) === resolve(homeDb) || member.path === ":memory:" || existsSync(member.path),
  );
}

function ensureProjectsTable(db: DatabaseSync): void {
  db.exec(PROJECTS_DDL);
}

// Registry layouts before the home/registry split kept the projects table
// inside home.sqlite3. When the registry file is missing but a sibling
// legacy home.sqlite3 holds project rows, copy them over once so an
// upgraded install keeps every registration. The copy is non-destructive:
// the legacy rows stay in place, so an older binary pointed at the same
// RECALL_HOME keeps working, and nothing on the new layout reads them.
function migrateLegacyRegistry(registryDb: string): void {
  if (registryDb === ":memory:" || existsSync(registryDb)) return;
  const legacy = join(dirname(registryDb), "home.sqlite3");
  if (resolve(legacy) === resolve(registryDb) || !existsSync(legacy)) return;

  let rows: ProjectRow[];
  try {
    const source = new DatabaseSync(legacy, { readOnly: true });
    try {
      rows = source
        .prepare("SELECT slug, root_path, db_path, description, created_at FROM projects")
        .all() as unknown as ProjectRow[];
    } finally {
      source.close();
    }
  } catch {
    return; // no projects table, or an unreadable legacy file: nothing to migrate
  }
  if (rows.length === 0) return;

  const db = new DatabaseSync(registryDb);
  try {
    ensureProjectsTable(db);
    const insert = db.prepare(
      "INSERT OR IGNORE INTO projects(root_path, slug, db_path, description, created_at) VALUES(?,?,?,?,?)",
    );
    for (const row of rows) {
      insert.run(row.root_path, row.slug, row.db_path, row.description, row.created_at);
    }
  } finally {
    db.close();
  }
}

function getProjectByRoot(db: DatabaseSync, rootPath: string): ProjectRecord | undefined {
  const row = db
    .prepare("SELECT slug, root_path, db_path, description, created_at FROM projects WHERE root_path = ?")
    .get(rootPath) as ProjectRow | undefined;
  return row ? rowToRecord(row) : undefined;
}

function uniqueSlug(db: DatabaseSync, baseSlug: string, rootPath: string): string {
  let candidate = baseSlug;
  if (candidate === "home" || slugOwnedByDifferentRoot(db, candidate, rootPath)) {
    const prefix = candidate === "home" ? "project-home" : candidate;
    candidate = `${prefix}-${rootHash(rootPath)}`;
  }
  while (candidate === "home" || slugOwnedByDifferentRoot(db, candidate, rootPath)) {
    candidate = `${baseSlug}-${rootHash(`${rootPath}:${candidate}`)}`;
  }
  return candidate;
}

function slugOwnedByDifferentRoot(db: DatabaseSync, slug: string, rootPath: string): boolean {
  const row = db.prepare("SELECT root_path FROM projects WHERE slug = ?").get(slug) as
    | { root_path: string }
    | undefined;
  return row !== undefined && canonicalPath(row.root_path) !== rootPath;
}

export function findProjectForCwd(cwd: string, projects: ProjectRecord[]): ProjectRecord | undefined {
  const byRoot = new Map(projects.map((project) => [canonicalPath(project.rootPath), project]));
  let dir = canonicalPath(cwd);
  for (;;) {
    const hit = byRoot.get(dir);
    if (hit) return hit;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function rowToRecord(row: ProjectRow): ProjectRecord {
  return {
    slug: row.slug,
    rootPath: canonicalPath(row.root_path),
    dbPath: row.db_path,
    description: row.description,
    createdAt: row.created_at,
  };
}

function canonicalPath(path: string): string {
  const resolved = resolve(path);
  try {
    // .native expands Windows 8.3 short names (RUNNER~1), so a root recorded
    // from git's long-form path matches a cwd reached through a short one.
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function rootHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 6);
}
