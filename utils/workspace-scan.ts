/**
 * What agents leave behind in a project, and which of it is safe to delete.
 *
 * helyx creates no worktrees itself. Claude Code, the review skills and the
 * orchestrators do, inside the project, and nobody takes them away. So who made
 * a folder cannot be looked up; what can be checked is whether anything in it
 * exists nowhere else. `remove` means every check passed. Any doubt is `ask`,
 * with the doubt as the reason. A check that could not run is neither: it is
 * reported as a problem and the folder is left alone.
 */

import { existsSync } from "node:fs";
import { lstat, readFile, readdir, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import type postgres from "postgres";

const DAY_MS = 86_400_000;
const COMMAND_TIMEOUT_MS = 120_000;

/** Nothing touched more recently than this is looked at. */
export const IDLE_DAYS = 7;

/** Where agents put worktrees. A worktree anywhere else may be the operator's own. */
const AGENT_ROOTS = [".worktrees", join(".claude", "worktrees")];
/** The same, plus where keryx reviews check branches out, in any checkout of the project. */
const AGENT_PLACE = /\/(\.worktrees|\.claude\/worktrees|\.metaproject\/worktrees|\.metaproject\/data\/reviews?)\//;
/** The one doubt that is about the place and not about the content. */
export const OUTSIDE = "лежит не в папке для агентов";

/** Tool caches at the top of a project that are rebuilt on the next run. */
const CACHES = [
  ".turbo", ".parcel-cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".nyc_output",
  "coverage", join("node_modules", ".cache"), join(".next", "cache"),
];

/** Ignored directories that a build or an install recreates. */
const REBUILT_DIRS = new Set([
  "node_modules", "dist", "build", "out", "target", "coverage", ".next", ".nuxt", ".svelte-kit", ".vite",
  ".turbo", ".cache", ".parcel-cache", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".venv", "venv", ".gradle", "graphify-out",
]);
const REBUILT_FILE = /(\.(log|pyc|tsbuildinfo)|\/\.DS_Store|\/\.eslintcache)$/;
/**
 * What keryx writes from the sources or from a command's output, tracked or not.
 *
 * Named one by one: `.metaproject/data` also holds review reports and memories,
 * which nothing writes again.
 */
const KERYX_GENERATED = new RegExp(
  "^\\.metaproject/(" + [
    "(runtime|core|reports)/",
    "data/gdgraph/",
    "data/testing/((context\\.(json|md)|recommendations\\.md)$|(artifacts|history|logs|raw|storage)/)",
    "data/memory/(artifacts|index|embeddings|raw|storage)/",
    "data/(gdctx|gdwiki|health|security)/(artifacts|history|link-check|queries|raw|storage|summaries)/",
    "data/tasks/(runtime|logs)/",
  ].join("|") + ")",
);

export type CandidateKind = "worktree" | "folder" | "cache";

export interface Candidate {
  kind: CandidateKind;
  project: string;
  /** The main checkout the item belongs to. */
  repo: string;
  path: string;
  verdict: "remove" | "ask";
  reasons: string[];
  /** The commit a worktree is on; empty for the other kinds. */
  head: string;
  /** Changed files that a tool writes again, so they are no doubt. */
  generated: string[];
}

export interface ScanInput {
  project: string;
  path: string;
  /** Paths that must survive: registered projects, running sessions. */
  inUse: string[];
  now: number;
  /** Look at this one path only. */
  only?: string;
  onProblem?: (path: string, message: string) => void;
}

async function run(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  // A GIT_DIR inherited from a hook would point every command at one repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const proc = Bun.spawn(cmd, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...env, LC_ALL: "C" },
    timeout: COMMAND_TIMEOUT_MS,
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

async function must(cmd: string[]): Promise<string> {
  const { code, stdout, stderr } = await run(cmd);
  if (code !== 0) throw new Error(`${cmd.slice(0, 6).join(" ")}: ${stderr.trim().slice(0, 200) || `exit ${code}`}`);
  return stdout;
}

/** `--no-optional-locks`: a plain `git status` rewrites the index, which would make every folder look busy. */
const git = (dir: string, ...args: string[]) => must(["git", "--no-optional-locks", "-C", dir, ...args]);

const within = (path: string, parent: string) => path === parent || path.startsWith(parent + sep);
const real = (path: string) => realpath(path).catch(() => path);

/**
 * Whether anything under `path` changed after `since`.
 *
 * By ctime: a file moved in keeps its old modification time. `find` fails on a
 * folder it may not read, and then the answer is unknown, not "no".
 */
export async function changedSince(path: string, since: Date): Promise<boolean> {
  return (await must(["find", path, "-newerct", since.toISOString(), "-print", "-quit"])) !== "";
}

export async function sizeKb(path: string): Promise<number> {
  const { stdout } = await run(["du", "-sk", path]);
  return parseInt(stdout, 10) || 0;
}

/** Working directories of the running processes, or null when they cannot be listed. */
async function processDirs(): Promise<string[] | null> {
  if (existsSync("/proc/self/cwd")) {
    const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
    const dirs = await Promise.all(pids.map((pid) => readlink(`/proc/${pid}/cwd`).catch(() => "")));
    return dirs.filter(Boolean);
  }
  const { stdout } = await run(["lsof", "-a", "-d", "cwd", "-Fn"]).catch(() => ({ stdout: "" }));
  const dirs = stdout.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
  return dirs.length > 0 ? dirs : null;
}

interface Worktree {
  path: string;
  head: string;
  /** Empty when the HEAD is detached. */
  branch: string;
  locked: string | null;
  prunable: boolean;
}

/** The main checkout comes first. */
export function parseWorktrees(porcelain: string): Worktree[] {
  return porcelain.split("\n\n").filter((block) => block.trim()).map((block) => {
    const fields = new Map(block.trim().split("\n").map((line) => {
      const cut = line.indexOf(" ");
      return cut === -1 ? [line, ""] : [line.slice(0, cut), line.slice(cut + 1)];
    }));
    return {
      path: fields.get("worktree") ?? "",
      head: fields.get("HEAD") ?? "",
      branch: (fields.get("branch") ?? "").replace(/^refs\/heads\//, ""),
      locked: fields.get("locked") ?? null,
      prunable: fields.has("prunable"),
    };
  });
}

/** Changed or untracked entries, and ignored ones, from `status --porcelain -z`. */
export function parseStatus(output: string): { changed: string[]; ignored: string[] } {
  const changed: string[] = [];
  const ignored: string[] = [];
  const entries = output.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry) continue;
    (entry.startsWith("!!") ? ignored : changed).push(entry.slice(3));
    // A rename is followed by the old name as an entry of its own.
    if (/^(R|C|.R|.C)/.test(entry)) i++;
  }
  return { changed, ignored };
}

export function isRebuilt(ignored: string): boolean {
  if (KERYX_GENERATED.test(ignored)) return true;
  // Only a directory ignored as a whole. `build/key.pem` ignored on its own is
  // not build output just because of where it lies.
  if (ignored.endsWith("/")) return REBUILT_DIRS.has(basename(ignored));
  return REBUILT_FILE.test(`/${ignored}`);
}

/** Whether every file in `copy` also exists, byte for byte, in `original`. */
async function sameIn(original: string, copy: string): Promise<boolean> {
  const info = await lstat(copy);
  if (info.isDirectory()) {
    for (const name of await readdir(copy)) {
      if (!(await sameIn(join(original, name), join(copy, name)))) return false;
    }
    return true;
  }
  const other = await lstat(original).catch(() => null);
  if (!info.isFile() || !other?.isFile() || other.size !== info.size) return false;
  return (await readFile(copy)).equals(await readFile(original));
}

const named = (items: string[]) => items.slice(0, 3).join(", ") + (items.length > 3 ? ` и ещё ${items.length - 3}` : "");

async function countCommits(dir: string, args: string[]): Promise<number> {
  return Number((await git(dir, "rev-list", "--count", ...args)).trim());
}

/** What would be lost, or is unclear, if this worktree were deleted. */
async function worktreeDoubts(tree: Worktree, main: Worktree, gitDir: string): Promise<{ doubts: string[]; generated: string[] }> {
  const doubts: string[] = [];
  if (tree.locked !== null) doubts.push(`заблокирована в git${tree.locked ? `: ${tree.locked}` : ""}`);

  const { changed: all, ignored } = parseStatus(await git(
    tree.path, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none",
  ));
  const generated = all.filter((path) => KERYX_GENERATED.test(path));
  const changed = all.filter((path) => !KERYX_GENERATED.test(path));
  if (changed.length > 0) doubts.push(`незакоммиченные файлы (${changed.length}): ${named(changed)}`);

  const own: string[] = [];
  for (const entry of ignored) {
    if (isRebuilt(entry)) continue;
    // Usually node_modules of the main checkout. Only the link goes, not what it points to.
    if ((await lstat(join(tree.path, entry))).isSymbolicLink()) continue;
    // Usually a copy of the project's own .env, which stays where it is.
    if (!(await sameIn(join(main.path, entry), join(tree.path, entry)))) own.push(entry);
  }
  if (own.length > 0) doubts.push(`файлы вне git: ${named(own)}`);

  // Git reports files with these flags as unchanged whatever is in them.
  const hidden = (await git(tree.path, "ls-files", "-v", "-z")).split("\0")
    .filter((line) => /^[a-zS] /.test(line) && existsSync(join(tree.path, line.slice(2))));
  if (hidden.length > 0) doubts.push(`git не следит за изменениями в: ${named(hidden.map((l) => l.slice(2)))}`);

  // On a remote or in the main checkout's history: anywhere but here.
  const elsewhere = ["--not", "--remotes", ...(main.head ? [main.head] : [])];
  const unpushed = await countCommits(tree.path, ["HEAD", ...elsewhere]);
  if (unpushed > 0) {
    doubts.push(`неотправленные коммиты: ${unpushed}` + (tree.branch ? ` (ветка ${tree.branch} останется)` : " (без ветки, пропадут)"));
  } else if (!tree.branch) {
    // Left behind by a checkout, known only to the reflog that goes with the folder.
    const seen = [...new Set((await git(tree.path, "log", "-g", "--format=%H", "HEAD")).split("\n").filter(Boolean))];
    const lost = seen.length > 0 ? await countCommits(tree.path, [...seen, "--not", "--all"]) : 0;
    if (lost > 0) doubts.push(`коммиты без ветки: ${lost}`);
  }

  if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"]
    .some((name) => existsSync(join(gitDir, name)))) doubts.push("незавершённый merge или rebase");
  if (existsSync(join(gitDir, "modules"))) doubts.push("есть подмодули");
  return { doubts, generated };
}

/**
 * Everything stale in one project, one item at a time.
 *
 * A generator, so the caller can delete each item right after it was checked
 * and not minutes later, when the rest of the project has been read.
 */
export async function* scanProject(input: ScanInput): AsyncGenerator<Candidate> {
  const { project, now, only } = input;
  if (!existsSync(input.path)) return;
  if ((await run(["git", "-C", input.path, "rev-parse", "--git-dir"])).code !== 0) return;

  const trees = parseWorktrees(await git(input.path, "worktree", "list", "--porcelain"));
  const main = trees[0]!;
  const cutoff = new Date(now - IDLE_DAYS * DAY_MS);
  const roots = await Promise.all(AGENT_ROOTS.map((root) => real(join(main.path, root))));
  const temp = [await real(tmpdir()), await real("/tmp")];
  const reserved = await Promise.all(input.inUse.map(real));

  const check = async (
    kind: CandidateKind,
    path: string,
    inspect: () => Promise<{ doubts: string[]; head?: string; generated?: string[] } | null>,
  ): Promise<Candidate | null> => {
    if (only && path !== only) return null;
    try {
      const resolved = await real(path);
      if (reserved.some((used) => within(used, resolved))) return null;
      const found = await inspect();
      if (!found || await changedSince(path, cutoff)) return null;
      // Last, so that it is as fresh as possible when the caller deletes.
      const running = await processDirs();
      if (running?.some((dir) => within(dir, resolved))) return null;
      const reasons = running ? found.doubts : [...found.doubts, "не удалось проверить, работает ли в ней кто-то"];
      return {
        kind, project, repo: main.path, path, reasons,
        verdict: reasons.length ? "ask" : "remove",
        head: found.head ?? "",
        generated: found.generated ?? [],
      };
    } catch (err: any) {
      input.onProblem?.(path, err?.message ?? String(err));
      return null;
    }
  };

  for (const tree of trees.slice(1)) {
    // Without its folder it is one line of bookkeeping that `git gc` drops. With
    // a folder but no link to git it is checked as a loose folder below.
    if (tree.prunable || !existsSync(tree.path)) continue;
    // Deleting this one would take the other one with it.
    if (trees.some((other) => other !== tree && within(other.path, tree.path))) continue;
    const found = await check("worktree", tree.path, async () => {
      const [top, gitDir] = (await git(tree.path, "rev-parse", "--show-toplevel", "--absolute-git-dir")).trim().split("\n");
      // In a broken worktree git answers for the repository around it.
      if (await real(top!) !== await real(tree.path)) throw new Error("not a worktree of its own");
      for (const file of ["HEAD", "index", join("logs", "HEAD")]) {
        const info = await lstat(join(gitDir!, file)).catch(() => null);
        if (info && info.mtime > cutoff) return null;
      }
      const { doubts, generated } = await worktreeDoubts(tree, main, gitDir!);
      const path = await real(tree.path);
      if (!AGENT_PLACE.test(path) && !temp.some((place) => within(path, place))) doubts.unshift(OUTSIDE);
      return { doubts, head: tree.head, generated };
    });
    if (found) yield found;
  }

  const registered = await Promise.all(trees.filter((t) => !t.prunable).map((t) => real(t.path)));
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (!entry.isDirectory() || registered.some((tree) => within(tree, path))) continue;
      const found = await check("folder", path, async () => {
        const empty = (await must(["find", path, "!", "-type", "d", "-print", "-quit"])) === "";
        return { doubts: empty ? [] : ["git про неё не знает, содержимое не проверить"] };
      });
      if (found) yield found;
    }
  }

  for (const name of CACHES) {
    const path = join(main.path, name);
    const info = await lstat(path).catch(() => null);
    // A linked node_modules puts the cache in somebody else's folder.
    if (!info?.isDirectory() || await real(path) !== join(await real(main.path), name)) continue;
    const found = await check("cache", path, async () => {
      const ignored = (await run(["git", "-C", main.path, "check-ignore", "-q", name])).code === 0;
      const tracked = await git(main.path, "ls-files", "--", name);
      return ignored && !tracked ? { doubts: [] } : null;
    });
    if (found) yield found;
  }
}

/** Undo changes to generated files, so that git's own check sees only the others. */
async function restore(dir: string, files: string[]): Promise<void> {
  await git(dir, "reset", "-q", "--", ...files);
  const tracked = (await git(dir, "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...files)).split("\0").filter(Boolean);
  if (tracked.length > 0) await git(dir, "checkout", "-q", "HEAD", "--", ...tracked);
  for (const file of files) if (!tracked.includes(file)) await rm(join(dir, file), { force: true });
}

/**
 * Delete one checked item.
 *
 * Without `force` git makes its own check and refuses a worktree with changed or
 * untracked files, so an automatic deletion has to pass both.
 */
export async function removeCandidate(item: Candidate, force: boolean): Promise<void> {
  if (item.kind === "worktree") {
    if (!force && item.generated.length > 0) await restore(item.path, item.generated);
    // Twice: once for changed files, once for a lock.
    await git(item.repo, "worktree", "remove", ...(force ? ["--force", "--force"] : []), "--", item.path);
  } else {
    await rm(item.path, { recursive: true });
  }
  if (existsSync(item.path)) throw new Error("the folder is still there");
}

/** The path as the operator knows it: inside the project, or in full. */
export function shownPath(item: { repo: string; path: string }): string {
  const inside = relative(item.repo, item.path);
  return inside.startsWith("..") ? item.path : inside;
}

export function formatSize(kb: number): string {
  if (kb < 1024) return `${kb} КБ`;
  if (kb < 1024 * 1024) return `${Math.round(kb / 1024)} МБ`;
  return `${(kb / 1024 / 1024).toFixed(1)} ГБ`;
}

/** Paths that are in use whatever their age: every project, every live session. */
export async function pathsInUse(sql: postgres.Sql, ownDir: string): Promise<string[]> {
  const rows = await sql<{ path: string }[]>`
    SELECT path FROM projects
    UNION SELECT project_path FROM sessions WHERE status = 'active' AND project_path IS NOT NULL
  `;
  return [ownDir, ...rows.map((r) => r.path)];
}
