/**
 * The review card: parsing what reviewers answer, rendering it for Telegram,
 * and the buttons that act on it.
 *
 * The rule most of these hold still: an answer that could not be read is never
 * shown as "nothing found".
 */

import { describe, test, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  autoReviewTargets,
  buildCardDraft,
  createReviewCard,
  dismissedTitles,
  getReviewCard,
  parseFindings,
  parseReviewCallback,
  renderFixRequest,
  renderReviewCard,
  reviewCardKeyboard,
  scheduledReviewRequest,
  sendCardToSession,
  setAutoReview,
  skipReviewCard,
  type ReviewCard,
} from "../../services/review-card.ts";
import {
  buildReviewPrompt,
  callClaudeReview,
  codexArgv,
  defaultBranchOf,
  projectReviewDiff,
  REVIEW_REQUEST_BUDGET_BYTES,
  type ReviewerReport,
} from "../../services/reviewer-service.ts";
import { runDirName } from "../../services/review-artifacts.ts";
import { postReviewCard } from "../../scripts/supervisor.ts";
import { handleReviewCardCallback } from "../../bot/commands/review-card.ts";
import { sql } from "../../memory/db.ts";
import { installFakeFetch } from "../fixtures/fake-fetch.ts";

const block = (items: unknown) => "Some prose.\n\n```findings\n" + JSON.stringify(items, null, 2) + "\n```\n";
const item = (over: Record<string, unknown> = {}) => ({
  severity: "high", file: "src/a.ts", line: 12, title: "Утечка дескриптора", detail: "Файл не закрывается.", ...over,
});
const report = (over: Partial<ReviewerReport> = {}): ReviewerReport => ({
  reviewerId: "codex", label: "Codex", model: "m", ok: true, content: block([item()]), ...over,
});
const TARGET = { projectId: 7 as number | null, projectName: "demo", branch: "feat/x", head: "abcdef1234567890" };
const draft = (...reports: ReviewerReport[]) => buildCardDraft({ mode: "external", reports }, TARGET);
const card = (over: Partial<ReviewCard> = {}, ...reports: ReviewerReport[]): ReviewCard => ({
  ...draft(...(reports.length ? reports : [report()])),
  id: 3, status: "open", chatId: null, messageId: null, ...over,
});

describe("parseFindings", () => {
  test("reads the tagged block after the prose", () => {
    expect(parseFindings(block([item()]), "Codex")).toEqual([
      { severity: "high", file: "src/a.ts", line: 12, title: "Утечка дескриптора", detail: "Файл не закрывается.", reviewer: "Codex" },
    ]);
  });

  test("an empty list is an answer; a missing or broken one is not", () => {
    expect(parseFindings(block([]), "x")).toEqual([]);
    expect(parseFindings("Looks fine to me.", "x")).toBeNull();
    expect(parseFindings("```findings\n[{oops\n```", "x")).toBeNull();
    expect(parseFindings("```findings\n{}\n```", "x")).toBeNull();
  });

  test("one unreadable entry makes the whole list unreadable", () => {
    expect(parseFindings(block([item(), 42]), "x")).toBeNull();
  });

  test("the last block wins, and a fence quoted inside a string does not end it", () => {
    const quoted = block([item({ title: "example" })]) + block([item({ detail: "use ```ts\nx\n``` here" })]);
    const found = parseFindings(quoted, "x")!;
    expect(found).toHaveLength(1);
    expect(found[0]!.detail).toContain("```ts");
  });

  test("odd values are kept in a usable form", () => {
    expect(parseFindings(block([item({ severity: "critical", line: "soon", file: "" })]), "x")![0])
      .toMatchObject({ severity: "medium", line: null, file: null });
  });
});

describe("the request", () => {
  test("keeps its format instructions inside the byte budget, dismissed titles included", () => {
    const request = scheduledReviewRequest("feat/x", Array.from({ length: 30 }, () => "я".repeat(300)));
    const prompt = buildReviewPrompt(request, "diff");
    expect(new TextEncoder().encode(request).length).toBeLessThanOrEqual(REVIEW_REQUEST_BUDGET_BYTES);
    expect(prompt).toContain("```findings");
  });
});

describe("rendering", () => {
  test("findings are ordered by severity and escaped", () => {
    const text = renderReviewCard(draft(
      report({ content: block([item({ severity: "low", title: "minor" }), item({ title: "a < b && c" })]) }),
    ));
    expect(text).toContain("Находок: 2 (🔴 1 · 🟡 1)");
    expect(text).toContain("a &lt; b &amp;&amp; c");
    expect(text.indexOf("a &lt; b")).toBeLessThan(text.indexOf("minor"));
    expect(text).toContain("<code>src/a.ts:12</code> · Codex");
  });

  test("an answer without a list is shown as such, never as a clean review", () => {
    const text = renderReviewCard(draft(report({ content: "There is a race in poll()." })));
    expect(text).not.toContain("Замечаний нет");
    expect(text).toContain("без списка находок");
    expect(text).toContain("There is a race in poll().");
  });

  test("a clean review says so, and still names the reviewer that was down", () => {
    const text = renderReviewCard(draft(
      report({ content: block([]) }),
      report({ label: "DeepSeek", ok: false, content: undefined, error: "limit/balance" }),
    ));
    expect(text).toContain("✅ Замечаний нет");
    expect(text).toContain("DeepSeek не ответил: limit/balance");
  });

  test("nobody answered: no verdict and no buttons", () => {
    const c = card({}, report({ ok: false, content: undefined, error: "limit" }));
    expect(renderReviewCard(c)).toContain("Ни один ревьюер не ответил");
    expect(renderReviewCard(c)).not.toContain("Замечаний нет");
    expect(reviewCardKeyboard(c)).toEqual([]);
  });

  test("a long list stays within one message and says how much is missing", () => {
    const many = Array.from({ length: 40 }, (_, i) => item({ title: `<${i}> ${"т".repeat(300)}`, detail: "&".repeat(400) }));
    const text = renderReviewCard({ ...draft(report({ content: block(many) })), status: "fixing" });
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/…и ещё \d+ — в полном отчёте/);
    expect(text).toContain("Отправлено в сессию");
  });

  test("buttons: decided cards keep only the report, a card without a project cannot be fixed", () => {
    const labels = (c: ReviewCard) => reviewCardKeyboard(c).flat().map((b) => b.callback_data);
    expect(labels(card())).toEqual(["rev:fix:3", "rev:skip:3", "rev:report:3"]);
    expect(labels(card({ status: "skipped" }))).toEqual(["rev:report:3"]);
    expect(labels(card({ projectId: null }))).toEqual(["rev:skip:3", "rev:report:3"]);
  });

  test("callback data round-trips, and junk is refused", () => {
    expect(parseReviewCallback("rev:fix:3")).toEqual({ action: "fix", cardId: 3 });
    expect(parseReviewCallback("rev:auto:4:off")).toEqual({ action: "auto", projectId: 4, enabled: false });
    expect(parseReviewCallback("rev:fix:3x")).toBeNull();
    expect(parseReviewCallback("rev:drop:3")).toBeNull();
  });

  test("the fix request carries every finding and tells the session to verify", () => {
    const text = renderFixRequest(card({}, report(), report({ label: "Claude", content: "prose only" })));
    expect(text).toContain("feat/x");
    expect(text).toContain("src/a.ts:12 — Утечка дескриптора");
    expect(text).toContain("prose only");
    expect(text).toContain("проверь каждую по коду");
  });
});

describe("reviewing a project other than the current directory", () => {
  let repo: string;
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  };

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "helyx-review-"));
    git("init", "-q", "-b", "master");
    await writeFile(join(repo, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "first");
    git("checkout", "-qb", "feat/y");
  });
  afterEach(() => rm(repo, { recursive: true, force: true }));

  test("the diff is that project's, against its own trunk, new files included", async () => {
    await writeFile(join(repo, "a.txt"), "two\n");
    await writeFile(join(repo, "new.txt"), "fresh\n");
    const diff = await projectReviewDiff(repo);
    expect(diff).toContain("+two");
    expect(diff).toContain("+fresh");
    expect(await defaultBranchOf(repo)).toBe("master");
  });

  test("the remote's own answer decides what the trunk is", async () => {
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    expect(await defaultBranchOf(repo)).toBe("develop");
  });

  test("a merged branch is not compared with a stale local trunk", async () => {
    await writeFile(join(repo, "a.txt"), "merged\n");
    git("commit", "-qam", "work");
    git("update-ref", "refs/remotes/origin/master", "HEAD");
    expect(await projectReviewDiff(repo)).toBe("");
  });

  test("a directory that does not exist reads as no change", async () => {
    expect(await projectReviewDiff(join(repo, "gone"))).toBe("");
  });

  test("CLI reviewers read the code of the project they review", async () => {
    expect(codexArgv("m", "p", "/p/one")).toEqual(["npx", "@openai/codex", "exec", "-m", "m", "-C", "/p/one", "p"]);
    let seen: string | undefined;
    await callClaudeReview(
      { id: "claude", kind: "claude", model: "m", enabled: true },
      "p",
      async (_argv, _env, cwd) => { seen = cwd; return { stdout: "ok", stderr: "", exitCode: 0 }; },
      () => "/bin/claude",
      "/p/one",
    );
    expect(seen).toBe("/p/one");
  });

  test("two projects with the same branch name keep separate artifacts", () => {
    const meta = {
      trigger: "scheduled", prompt: "", startedAt: 0, finishedAt: 0,
      git: { branch: "feat/x", head: "", mergeBase: "", diffBytes: 0 },
    };
    expect(runDirName({ ...meta, project: "One" })).toBe("1970-01-01T00-00-00-one-feat-x");
    expect(runDirName(meta)).toBe("1970-01-01T00-00-00-feat-x");
  });
});

describe.skipIf(!process.env.HELYX_TEST_DATABASE)("cards in the database", () => {
  const NAME = "review-card-fixture";
  let projectId: number;

  let restore: () => void;

  async function cleanup(): Promise<void> {
    await sql`DELETE FROM message_queue WHERE session_id IN (SELECT id FROM sessions WHERE project = ${NAME})`;
    await sql`DELETE FROM sessions WHERE project = ${NAME}`;
    await sql`DELETE FROM projects WHERE name = ${NAME}`;
    await sql`UPDATE bot_config SET value = '' WHERE key = 'forum_chat_id'`;
  }
  const session = async (status: string): Promise<number> => {
    const [row] = await sql`
      INSERT INTO sessions (name, project, project_id, source, status, client_id)
      VALUES (${NAME}, ${NAME}, ${projectId}, 'remote', ${status}, ${NAME}) RETURNING id`;
    return row!.id as number;
  };
  const own = () => ({ ...draft(report()), projectId });

  beforeEach(async () => {
    ({ restore } = installFakeFetch());
    await cleanup();
    const [row] = await sql`
      INSERT INTO projects (name, path, tmux_session_name, forum_topic_id)
      VALUES (${NAME}, '/p/fixture', ${NAME}, 55) RETURNING id`;
    projectId = row!.id as number;
  });
  afterEach(() => restore());
  afterAll(cleanup);

  test("a card survives the round trip with its findings as data", async () => {
    const { card: saved } = await createReviewCard(sql, own());
    expect(await getReviewCard(sql, saved.id)).toEqual({ ...own(), id: saved.id, status: "open", chatId: null, messageId: null });
  });

  test("a newer review of the branch retires the open card, and only that one", async () => {
    const first = (await createReviewCard(sql, own())).card;
    const other = (await createReviewCard(sql, { ...own(), branch: "feat/z" })).card;
    const second = await createReviewCard(sql, own());
    expect(second.superseded.map((c) => c.id)).toEqual([first.id]);
    expect((await getReviewCard(sql, other.id))!.status).toBe("open");
  });

  test("fix queues the findings once, however often it is tapped", async () => {
    const sessionId = await session("active");
    const { card: c } = await createReviewCard(sql, own());
    const from = { chatId: "-1", user: "op" };

    const results = await Promise.all([sendCardToSession(sql, c.id, from), sendCardToSession(sql, c.id, from)]);

    expect(results.map((r) => r.status).sort()).toEqual(["decided", "done"]);
    const queued = await sql`SELECT content, delivered FROM message_queue WHERE session_id = ${sessionId}`;
    expect(queued).toHaveLength(1);
    expect(queued[0]!.content).toContain("Утечка дескриптора");
  });

  test("without a running session nothing is queued and the card stays open", async () => {
    await session("inactive");
    const { card: c } = await createReviewCard(sql, own());
    expect((await sendCardToSession(sql, c.id, { chatId: "-1", user: "op" })).status).toBe("no-session");
    expect((await getReviewCard(sql, c.id))!.status).toBe("open");
  });

  test("dismissed findings are remembered for that branch only", async () => {
    const { card: c } = await createReviewCard(sql, own());
    expect((await skipReviewCard(sql, c.id)).status).toBe("done");
    expect((await skipReviewCard(sql, c.id)).status).toBe("decided");
    expect((await skipReviewCard(sql, 0)).status).toBe("unknown");
    expect(await dismissedTitles(sql, projectId, "feat/x")).toEqual(["Утечка дескриптора"]);
    expect(await dismissedTitles(sql, projectId, "feat/z")).toEqual([]);
  });

  test("projects are off until enabled; the helyx checkout is on until disabled", async () => {
    const names = async (dir: string) => (await autoReviewTargets(sql, dir)).map((t) => t.name);
    expect(await names("/opt/helyx")).toEqual(["helyx"]);
    expect(await names("/p/fixture")).toEqual([NAME]);
    await setAutoReview(sql, projectId, true);
    expect(await names("/opt/helyx")).toEqual(["helyx", NAME]);
    await setAutoReview(sql, projectId, false);
    expect(await names("/p/fixture")).toEqual([]);
  });

  test("the card goes to the project's topic, and to the supervisor's when that fails", async () => {
    await sql`
      INSERT INTO bot_config (key, value) VALUES ('forum_chat_id', '-100500')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    const sent: any[] = [];
    const respond = (failForum: boolean) => {
      globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        sent.push(body);
        return failForum && body.chat_id === "-100500"
          ? new Response("topic deleted", { status: 400 })
          : Response.json({ ok: true, result: { message_id: 900 + sent.length } });
      }) as unknown as typeof fetch;
    };

    respond(false);
    await postReviewCard(sql, own(), 55);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ chat_id: "-100500", message_thread_id: 55 });

    respond(true);
    await postReviewCard(sql, own(), 55);
    expect(sent[2]).toMatchObject({ chat_id: "-100999000111", message_thread_id: 7 });
    // The replaced card is edited in place and loses its decision buttons.
    expect(sent[3]).toMatchObject({ chat_id: "-100500", message_id: 901 });
    expect(sent[3].text).toContain("более новое ревью");
    expect(JSON.stringify(sent[3].reply_markup)).not.toContain("rev:fix");
  });

  test("the fix button answers, redraws the card and removes itself", async () => {
    await session("active");
    const { card: c } = await createReviewCard(sql, own());
    const calls: Array<[string, any, any?]> = [];
    const ctx = {
      chat: { id: -1 }, from: { username: "op" }, callbackQuery: { message: {} },
      answerCallbackQuery: async (a: unknown) => { calls.push(["answer", a]); },
      editMessageText: async (text: string, extra: unknown) => { calls.push(["edit", text, extra]); },
    };

    await handleReviewCardCallback(ctx as never, `rev:fix:${c.id}`, sql);

    expect(calls[0]).toEqual(["answer", { text: "Отправил в сессию" }]);
    expect(calls[1]![1]).toContain("Отправлено в сессию на исправление");
    expect(JSON.stringify(calls[1]![2])).not.toContain("rev:fix");

  });
});
