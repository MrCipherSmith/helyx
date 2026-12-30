/** The workspace cleanup, against real git repositories and a real database. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { databaseAvailable, provisionTestDatabase, type TestDatabase } from "../fixtures/test-db.ts";
import { isRebuilt, OUTSIDE, parseStatus, removeCandidate, scanProject, type Candidate } from "../../utils/workspace-scan.ts";
import {
  cleanWorkspaces,
  decideCleanup,
  removeApproved,
  renderCleanupCard,
  runDailyCleanup,
  type CleanupRequest,
} from "../../services/workspace-cleanup.ts";

const DAY = 86_400_000;
/** Change times cannot be set back, so the clock is moved forward instead. */
const later = (days = 8) => Date.now() + days * DAY;

let base: string;
let repo: string;

function git(dir: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const out = Bun.spawnSync(
    ["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { env },
  );
  if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
  return out.stdout.toString().trim();
}

function put(path: string, text = "x"): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A worktree on its own branch, where agents put them. */
function tree(name: string, dir = join(repo, ".worktrees", name)): string {
  git(repo, "worktree", "add", "-q", "-b", name, dir, "origin/main");
  return dir;
}

async function scan(over: Partial<Parameters<typeof scanProject>[0]> = {}): Promise<Candidate[]> {
  const items: Candidate[] = [];
  for await (const item of scanProject({
    project: "demo", path: repo, inUse: [repo], now: later(), onProblem: (p, m) => { throw new Error(`${p}: ${m}`); }, ...over,
  })) items.push(item);
  return items;
}

const verdictOf = async (path: string) => {
  const item = (await scan()).find((i) => i.path === path);
  return item ? [item.verdict, item.reasons.join("; ")] : null;
};

function newRepo(): void {
  base = realpathSync(mkdtempSync(join(tmpdir(), "helyx-cleanup-")));
  repo = join(base, "demo");
  git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(base, "init", "-q", "-b", "main", "demo");
  put(join(repo, ".gitignore"), "node_modules\n.env\n*.pem\ncoverage/\n.turbo/\n.worktrees/\n.claude/\n");
  put(join(repo, "a.txt"));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  git(repo, "remote", "add", "origin", join(base, "origin.git"));
  git(repo, "push", "-q", "-u", "origin", "main");
}

const made: string[] = [];
beforeEach(() => { newRepo(); made.push(base); });
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

describe("what may go without asking", () => {
  test("a clean, pushed worktree, with dependencies and a copy of the project's .env", async () => {
    const dir = tree("done");
    put(join(repo, ".env"), "KEY=1");
    put(join(dir, ".env"), "KEY=1");
    put(join(dir, "node_modules", "pkg", "index.js"));

    expect(await verdictOf(dir)).toEqual(["remove", ""]);
  });

  test("a linked node_modules: the link goes, the packages stay", async () => {
    const dir = tree("linked");
    put(join(repo, "node_modules", "pkg", "index.js"));
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));

    const [item] = await scan();
    expect([item!.path, item!.verdict]).toEqual([dir, "remove"]);
    await removeCandidate(item!, false);
    expect([existsSync(dir), existsSync(join(repo, "node_modules", "pkg", "index.js"))]).toEqual([false, true]);
  });

  test("changes only in files keryx writes again, tracked or new", async () => {
    const graph = join(".metaproject", "data", "gdgraph");
    put(join(repo, graph, "artifacts", "summary.md"), "old");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "graph");
    git(repo, "push", "-q");
    const dir = tree("graph");
    put(join(dir, graph, "artifacts", "summary.md"), "new");
    put(join(dir, graph, ".provenance.json"));

    const [item] = await scan();
    expect([item!.verdict, item!.generated.length]).toEqual(["remove", 2]);
    await removeCandidate(item!, false);
    expect(existsSync(dir)).toBe(false);
  });

  test("a review checkout inside .metaproject", async () => {
    const dir = tree("review", join(repo, ".metaproject", "data", "review", "pr-1", "head"));
    expect(await verdictOf(dir)).toEqual(["remove", ""]);
  });

  test("commits merged into the project's own branch count as kept", async () => {
    const dir = tree("merged");
    put(join(dir, "b.txt"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "work");
    expect((await verdictOf(dir))![0]).toBe("ask");

    git(repo, "merge", "-q", "merged");
    expect(await verdictOf(dir)).toEqual(["remove", ""]);
  });

  test("an old ignored cache, but not a tracked one or one behind a link", async () => {
    put(join(repo, ".turbo", "x"));
    put(join(repo, ".pytest_cache", "x")); // not ignored
    mkdirSync(join(base, "shared", ".cache"), { recursive: true });
    symlinkSync(join(base, "shared"), join(repo, "node_modules"));

    expect((await scan()).map((i) => [i.path, i.verdict])).toEqual([[join(repo, ".turbo"), "remove"]]);
  });

  test("an empty leftover folder", async () => {
    mkdirSync(join(repo, ".claude", "worktrees", "old", "sub"), { recursive: true });
    expect(await verdictOf(join(repo, ".claude", "worktrees", "old"))).toEqual(["remove", ""]);
  });
});

describe("what needs a yes", () => {
  const cases: Array<[string, (dir: string) => void, string]> = [
    ["an edited file", (d) => put(join(d, "a.txt"), "changed"), "незакоммиченные файлы (1): a.txt"],
    ["an untracked file", (d) => put(join(d, "notes.md")), "незакоммиченные файлы (1): notes.md"],
    ["an untracked file the user's config hides", (d) => {
      git(repo, "config", "status.showUntrackedFiles", "no");
      put(join(d, "notes.md"));
    }, "незакоммиченные файлы (1): notes.md"],
    ["an .env the project does not have", (d) => put(join(d, ".env"), "KEY=2"), "файлы вне git: .env"],
    ["an ignored key inside build/", (d) => put(join(d, "build", "k.pem")), "файлы вне git: build/k.pem"],
    ["a file git was told to ignore changes in", (d) => {
      git(d, "update-index", "--assume-unchanged", "a.txt");
      put(join(d, "a.txt"), "changed");
    }, "git не следит за изменениями в: a.txt"],
    ["an unpushed commit", (d) => git(d, "commit", "-qm", "wip", "--allow-empty"), "неотправленные коммиты: 1 (ветка t останется)"],
    ["a lock", (d) => git(repo, "worktree", "lock", "--reason", "mine", d), "заблокирована в git: mine"],
    ["an unfinished bisect", (d) => git(d, "bisect", "start"), "незавершённый merge или rebase"],
  ];
  for (const [what, spoil, reason] of cases) {
    test(what, async () => {
      const dir = tree("t");
      spoil(dir);
      expect(await verdictOf(dir)).toEqual(["ask", reason]);
    });
  }

  test("a commit left behind on a detached HEAD", async () => {
    const dir = join(repo, ".worktrees", "loose");
    git(repo, "worktree", "add", "-q", "--detach", dir, "origin/main");
    git(dir, "commit", "-qm", "only here", "--allow-empty");
    expect(await verdictOf(dir)).toEqual(["ask", "неотправленные коммиты: 1 (без ветки, пропадут)"]);

    git(dir, "checkout", "-q", "origin/main");
    expect(await verdictOf(dir)).toEqual(["ask", "коммиты без ветки: 1"]);
  });

  test("a folder git does not know, also when its link to git is broken", async () => {
    put(join(repo, ".worktrees", "stray", "file"));
    const broken = tree("broken");
    rmSync(join(broken, ".git"));

    const items = await scan();
    expect(items.map((i) => [i.kind, i.verdict]).sort()).toEqual([["folder", "ask"], ["folder", "ask"]]);
  });
});

describe("what is left alone", () => {
  test("anything younger than a week", async () => {
    tree("fresh");
    expect(await scan({ now: later(6) })).toEqual([]);
  });

  test("a folder with a session or a process in it, and one that holds another worktree", async () => {
    const session = tree("session");
    const busy = tree("busy");
    const outer = tree("outer");
    git(repo, "worktree", "add", "-q", "-b", "inner", join(outer, "node_modules", "inner"), "origin/main");
    const sleeper = Bun.spawn(["sleep", "30"], { cwd: busy });
    try {
      const paths = (await scan({ inUse: [repo, join(session, "sub")] })).map((i) => i.path);
      expect(paths).toEqual([join(outer, "node_modules", "inner")]);
    } finally {
      sleeper.kill();
      await sleeper.exited;
    }
  });
});

test("a worktree outside the agent folders is asked about", async () => {
  // Everything here is under the temp directory, which counts as an agent folder.
  const home = join(import.meta.dir, `.cleanup-sibling-${process.pid}`);
  try {
    const dir = tree("sibling", home);
    expect(await verdictOf(dir)).toEqual(["ask", OUTSIDE]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("status output: a rename's old name is not a second file", () => {
  expect(parseStatus("R  new\0old\0?? x\0!! node_modules/\0")).toEqual({ changed: ["new", "x"], ignored: ["node_modules/"] });
});

test("only whole build folders count as rebuilt", () => {
  expect(["a/dist/", "x.log", ".metaproject/data/health/history/"].every(isRebuilt)).toBe(true);
  expect(["dist/key.pem", ".env", "data/", ".metaproject/", ".metaproject/data/review/", ".metaproject/data/memory/entries/"].some(isRebuilt)).toBe(false);
});

test("text from a repository cannot break the card", () => {
  const row = (i: number) => ({
    id: i, kind: "worktree", project: "<b>&".repeat(50), repo: "/r", path: `/r/${"<i>".repeat(200)}`,
    reasons: "<u>".repeat(400), head: "", size_kb: "2048", status: "open", chat_id: "1", message_id: 1,
  }) as unknown as CleanupRequest;
  const text = renderCleanupCard(Array.from({ length: 10 }, (_, i) => row(i)));
  expect(text).not.toContain("<i>");
  // Telegram counts the text after the markup is taken out.
  expect(text.replace(/<[^>]+>/g, "").replace(/&\w+;/g, "x").length).toBeLessThan(4096);
});

const reachable = await databaseAvailable();
describe.skipIf(!reachable)("the daily run", () => {
  let db: TestDatabase;
  let posts: Array<{ text: string; buttons: number }>;
  let edits: string[];

  beforeAll(async () => { db = await provisionTestDatabase(); });
  afterAll(async () => { await db?.drop(); });
  beforeEach(async () => {
    posts = [];
    edits = [];
    await db.sql`TRUNCATE cleanup_requests, admin_commands`;
    await db.sql`DELETE FROM projects`;
    await db.sql`DELETE FROM bot_config WHERE key = 'workspace_cleanup_ran'`;
    await db.sql`INSERT INTO projects (name, path, tmux_session_name) VALUES ('demo', ${repo}, 'demo')`;
  });

  const deps = (days = 8) => ({
    sql: db.sql,
    ownDir: repo,
    now: new Date(later(days)),
    post: async (text: string, keyboard?: unknown[]) => {
      posts.push({ text, buttons: keyboard?.length ?? 0 });
      return { chatId: "-100", messageId: 500 + posts.length };
    },
    edit: async (_chat: string, _id: number, text: string) => { edits.push(text); },
  });
  const requests = () => db.sql<CleanupRequest[]>`SELECT * FROM cleanup_requests ORDER BY id`;

  test("deletes the clean one, asks about the dirty one, and does not ask twice", async () => {
    const clean = tree("clean");
    const dirty = tree("dirty");
    put(join(dirty, "notes.md"));

    await cleanWorkspaces(deps());
    expect([existsSync(clean), existsSync(dirty)]).toEqual([false, true]);
    expect(git(repo, "branch", "--list", "clean")).toContain("clean");
    expect(posts.map((p) => p.buttons)).toEqual([0, 1]);
    expect(posts[0]!.text).toContain(".worktrees/clean");
    expect(posts[1]!.text).toContain("notes.md");

    await cleanWorkspaces(deps());
    expect(posts.length).toBe(2);
  });

  test("an approved folder is deleted once", async () => {
    const dir = tree("dirty");
    put(join(dir, "notes.md"));
    git(repo, "worktree", "lock", dir);
    await cleanWorkspaces(deps());
    const [request] = await requests();

    expect((await removeApproved(deps(), [request!.id])).ok).toBe(false); // not approved yet
    expect((await decideCleanup(db.sql, request!.id, "cleanup_rm")).decided).toBe(true);
    expect((await decideCleanup(db.sql, request!.id, "cleanup_rm")).decided).toBe(false);
    const commands = await db.sql`SELECT payload FROM admin_commands WHERE command = 'cleanup_remove'`;
    expect(commands.map((c) => c.payload)).toEqual([{ requestIds: [request!.id] }]);

    // The question was asked on the moved clock, so nothing here is newer than it.
    expect(await removeApproved(deps(9), [request!.id])).toEqual({ ok: true, output: `${dir}: deleted` });
    expect(existsSync(dir)).toBe(false);
    expect(edits.at(-1)).toContain("удалено");
  });

  test("a folder that changed after the question is kept", async () => {
    const dir = tree("dirty");
    put(join(dir, "notes.md"));
    await cleanWorkspaces(deps());
    const [request] = await requests();
    await db.sql`UPDATE cleanup_requests SET seen_at = now()`;
    await Bun.sleep(20);
    put(join(dir, "notes.md"), "new work");
    await decideCleanup(db.sql, request!.id, "cleanup_rm");

    expect((await removeApproved(deps(16), [request!.id])).ok).toBe(false);
    expect(existsSync(dir)).toBe(true);
    expect((await requests())[0]!.status).toBe("changed");
  });

  test("clean worktrees elsewhere are one card, answered with one tap", async () => {
    const home = join(import.meta.dir, `.cleanup-group-${process.pid}`);
    try {
      const [keep, one, two] = ["keep", "one", "two"].map((name) => tree(name, join(home, name)));
      const dirty = tree("dirty");
      put(join(dirty, "notes.md"));
      await cleanWorkspaces(deps());
      // One "all" row and one row of pins; then the doubtful folder on its own card.
      expect(posts.map((p) => p.buttons)).toEqual([2, 1]);

      const rows = await requests();
      const id = (path: string) => rows.find((r) => r.path === path)!.id;
      await decideCleanup(db.sql, id(keep!), "cleanup_keep");
      await decideCleanup(db.sql, id(one!), "cleanup_all");
      const [command] = await db.sql`SELECT payload FROM admin_commands WHERE command = 'cleanup_remove'`;
      expect((await removeApproved(deps(9), command!.payload.requestIds)).ok).toBe(true);

      expect([keep!, one!, two!, dirty].map((d) => existsSync(d))).toEqual([true, false, false, true]);
      expect(edits.length).toBe(1);

      // The same button never reaches a folder with something to lose.
      expect((await decideCleanup(db.sql, id(dirty), "cleanup_all")).decided).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a kept folder stays, even once it would pass every check", async () => {
    const dir = tree("dirty");
    put(join(dir, "notes.md"));
    await cleanWorkspaces(deps());
    await decideCleanup(db.sql, (await requests())[0]!.id, "cleanup_keep");
    rmSync(join(dir, "notes.md"));

    await cleanWorkspaces(deps());
    expect(existsSync(dir)).toBe(true);
    expect(posts.length).toBe(1);
  });

  test("a card Telegram refused is asked again", async () => {
    put(join(tree("dirty"), "notes.md"));
    await expect(cleanWorkspaces({ ...deps(), post: async () => null })).rejects.toThrow("Telegram");
    expect(await requests()).toHaveLength(0);
  });

  test("runs once a day, in its window, and not when off", async () => {
    const at = (h: number) => ({ ...deps(), now: new Date(2030, 0, 1, h, 0) });
    expect(await runDailyCleanup(null, at(10))).toBe(false);
    expect(await runDailyCleanup("09:30", at(8))).toBe(false);
    expect(await runDailyCleanup("09:30", at(10))).toBe(true);
    expect(await runDailyCleanup("09:30", at(11))).toBe(false);
  });
});
