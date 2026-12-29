/** The morning digest: when it goes out, who it names, and what it admits. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { databaseAvailable, provisionTestDatabase, type TestDatabase } from "../fixtures/test-db.ts";
import {
  collectDigest,
  digestDue,
  digestTime,
  renderDigest,
  sendMorningDigest,
  type Digest,
  type Wait,
} from "../../services/morning-digest.ts";

const at = (h: number, m = 0) => new Date(2026, 11, 29, h, m);
const NOW = at(9);
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const wait = (over: Partial<Wait> = {}): Wait => ({
  project: "demo",
  kind: "question",
  open: false,
  text: "Which database?",
  at: hoursAgo(5),
  chatId: "-1001234",
  messageId: 77,
  ...over,
});
const digest = (over: Partial<Digest> = {}): Digest => ({ waits: [], answers: [], limited: [], ...over });
const firstLine = (d: Digest) => renderDigest(d, NOW).split("\n")[0]!;

describe("the setting", () => {
  test("defaults to nine, can be moved, can be turned off", () => {
    expect(digestTime(undefined)).toBe("09:00");
    expect(digestTime("7:30")).toBe("07:30");
    expect(digestTime(" OFF ")).toBeNull();
    expect(digestTime("25:00")).toBe("09:00");
  });

  test("due from the set time until six hours later", () => {
    expect(digestDue("09:00", at(8, 59))).toBe(false);
    expect(digestDue("09:00", at(9))).toBe(true);
    expect(digestDue("09:00", at(14, 59))).toBe(true);
    expect(digestDue("09:00", at(15))).toBe(false);
  });
});

describe("the message", () => {
  test("the first line names who is waiting", () => {
    expect(firstLine(digest({ waits: [wait(), wait({ project: "api" }), wait({ at: hoursAgo(1) })] })))
      .toBe("⏳ <b>Тебя ждут: demo, api</b>");
    expect(firstLine(digest())).toBe("✅ <b>Тебя никто не ждёт</b>");
  });

  test("a failed check is not reported as nobody waiting", () => {
    expect(firstLine(digest({ waits: null }))).toContain("Не удалось проверить");
  });

  test("an answerable request leads its project, linked, with the rest counted", () => {
    const text = renderDigest(digest({
      waits: [wait({ at: hoursAgo(0.5) }), wait({ kind: "permission", open: true, at: hoursAgo(1), text: "Bash: $ ls" })],
    }), NOW);

    expect(text).toContain('<a href="https://t.me/c/1234/77">нужно разрешение</a>, 1 ч назад (и ещё 1)');
    expect(text).toContain("<i>Bash: $ ls</i>");
  });

  test("a private chat has no message link", () => {
    expect(renderDigest(digest({ waits: [wait({ chatId: "42" })] }), NOW)).not.toContain("t.me");
  });

  test("text from a project is escaped and cannot overflow a Telegram message", () => {
    const long = "<b>&".repeat(500);
    const names = Array.from({ length: 40 }, (_, i) => `project-${i}`);
    const text = renderDigest(digest({
      waits: names.map((project) => wait({ project, text: long })),
      answers: names.map((project) => ({ project, count: 3, last: long })),
    }), NOW);

    expect(text).not.toContain("<b>&<");
    expect(text).toContain("…и ещё 28");
    // Telegram's limit applies after entities are parsed.
    const visible = text.replace(/<[^>]+>/g, "").replace(/&(amp|lt|gt);/g, "x");
    expect(visible.length).toBeLessThan(4096);
  });

  test("a preview skips Markdown marks and empty lines", () => {
    const text = renderDigest(digest({ answers: [{ project: "demo", count: 1, last: "\n---\n## **Done**: `x`\nmore" }] }), NOW);
    expect(text).toContain("<i>Done: x</i>");
  });
});

const availability = await databaseAvailable();

(availability.available ? describe : describe.skip)("with a database", () => {
  let db: TestDatabase;
  let sessionId: number;

  beforeAll(async () => { db = await provisionTestDatabase(); }, 60_000);
  afterAll(async () => { await db?.drop(); });

  beforeEach(async () => {
    await db.sql`DELETE FROM bot_config WHERE key = 'morning_digest_sent'`;
    await db.sql`DELETE FROM question_requests`;
    await db.sql`DELETE FROM permission_requests`;
    await db.sql`DELETE FROM messages`;
    await db.sql`DELETE FROM sessions WHERE id <> 0`;
    const [row] = await db.sql`
      INSERT INTO sessions (name, project, project_path, client_id, source, status)
      VALUES ('demo', 'demo', '/p/demo', 'c1', 'remote', 'active') RETURNING id`;
    sessionId = row!.id;
  });

  const question = (createdAt: Date, state: { answered?: boolean; expired?: boolean } = {}) => db.sql`
    INSERT INTO question_requests (id, session_id, chat_id, questions, message_ids, created_at, answered_at, expired_at)
    VALUES (${crypto.randomUUID()}, ${sessionId}, '-1001234', ${db.sql.json([{ question: "Which database?" }])},
            ${db.sql.json([null, 77])}, ${createdAt}, ${state.answered ? createdAt : null}, ${state.expired ? createdAt : null})`;
  const permission = (createdAt: Date, status: string, over: { response?: string; archived?: boolean } = {}) => db.sql`
    INSERT INTO permission_requests (id, session_id, chat_id, tool_name, description, message_id, created_at, status, response, archived_at)
    VALUES (${crypto.randomUUID()}, ${sessionId}, '-1001234', 'Bash', ${"Bash\n$ make deploy"}, 78, ${createdAt}, ${status},
            ${over.response ?? null}, ${over.archived ? createdAt : null})`;
  const message = (role: string, content: string, createdAt: Date) => db.sql`
    INSERT INTO messages (session_id, chat_id, role, content, created_at)
    VALUES (${sessionId}, '-1001234', ${role}, ${content}, ${createdAt})`;
  const waits = async () => (await collectDigest(db.sql, NOW)).waits!;

  test("requests that timed out overnight are still waiting", async () => {
    await question(hoursAgo(7), { expired: true });
    await permission(hoursAgo(6), "expired", { archived: true });

    const found = await waits();

    expect(found.map((w) => [w.kind, w.open, w.text, w.messageId])).toEqual([
      ["question", false, "Which database?", 77],
      ["permission", false, "Bash: $ make deploy", 78],
    ]);
  });

  test("a request from the last minutes is open", async () => {
    await question(hoursAgo(0.1));
    await permission(hoursAgo(0.1), "pending");

    expect((await waits()).map((w) => w.open)).toEqual([true, true]);
  });

  test("answered, settled in the terminal, and too old do not count", async () => {
    await question(hoursAgo(7), { answered: true });
    await permission(hoursAgo(7), "approved", { response: "allow", archived: true });
    await permission(hoursAgo(7), "pending", { archived: true });
    await question(hoursAgo(80), { expired: true });

    expect(await waits()).toEqual([]);
  });

  test("a later message from the operator settles it, an earlier one does not", async () => {
    await question(hoursAgo(7), { expired: true });
    await message("user", "start", hoursAgo(8));
    await message("assistant", "which one?", hoursAgo(6));
    expect(await waits()).toHaveLength(1);

    await message("user", "postgres", hoursAgo(1));
    expect(await waits()).toEqual([]);
  });

  test("answers are counted for the last day, with the newest one", async () => {
    await message("assistant", "too old", hoursAgo(30));
    await message("assistant", "first", hoursAgo(5));
    await message("assistant", "second", hoursAgo(2));
    await message("user", "thanks", hoursAgo(1));

    expect((await collectDigest(db.sql, NOW)).answers).toEqual([{ project: "demo", count: 2, last: "second" }]);
  });

  test("sent once a day, and again the next day", async () => {
    const sent: string[] = [];
    const send = async (text: string) => { sent.push(text); return true; };
    const run = (now: Date, time: string | null = "09:00") => sendMorningDigest({ sql: db.sql, at: time, now, send });

    expect(await run(NOW, null)).toBe(false);
    expect(await run(at(8))).toBe(false);
    expect(await run(NOW)).toBe(true);
    expect(await run(at(9, 1))).toBe(false);
    expect(await run(new Date(2026, 11, 30, 9))).toBe(true);
    expect(sent).toHaveLength(2);
  });

  test("a digest Telegram did not take is tried again", async () => {
    const run = (send: () => Promise<boolean>) => sendMorningDigest({ sql: db.sql, at: "09:00", now: NOW, send });

    expect(await run(async () => false)).toBe(false);
    await expect(run(async () => { throw new Error("offline"); })).rejects.toThrow("offline");
    expect(await run(async () => true)).toBe(true);
  });
});
