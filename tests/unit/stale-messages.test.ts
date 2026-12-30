import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SessionManager } from "../../channel/session.ts";
import { setAsideStaleMessages, staleNotice, STALE_MESSAGE_DAYS } from "../../channel/stale-messages.ts";
import { databaseAvailable, provisionTestDatabase, type TestDatabase } from "../fixtures/test-db.ts";

const available = (await databaseAvailable()).available;

describe("staleNotice", () => {
  test("shows the date and a short preview, and counts what it leaves out", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      id: i, chat_id: "1", content: `find\n${"x".repeat(300)}`, created_at: "2026-09-12T10:00:00Z",
    }));
    const text = staleNotice(rows);
    expect(text).toContain("(12)");
    expect(text).toContain("• 2026-09-12: find xxx");
    expect(text).toContain("ещё 2");
    expect(text.length).toBeLessThan(4096);
  });
});

describe.skipIf(!available)("stale messages on a real queue", () => {
  let db: TestDatabase;
  let sessionId: number;

  beforeAll(async () => { db = await provisionTestDatabase(); });
  afterAll(async () => { await db.drop(); });

  beforeEach(async () => {
    await db.sql`TRUNCATE message_queue`;
    const [s] = await db.sql`
      INSERT INTO sessions (name, client_id, source, status, project_path)
      VALUES ('demo', ${`c-${crypto.randomUUID()}`}, 'local', 'active', ${`/p/${crypto.randomUUID()}`}) RETURNING id
    `;
    sessionId = Number(s.id);
  });

  async function queue(content: string, ageDays: number, claimed: boolean, chat = "-100"): Promise<number> {
    const [row] = await db.sql`
      INSERT INTO message_queue (session_id, chat_id, from_user, content, created_at, claimed_at)
      VALUES (${sessionId}, ${chat}, 'op', ${content}, now() - make_interval(hours => ${Math.round(ageDays * 24)}),
              ${claimed ? new Date() : null})
      RETURNING id
    `;
    return Number(row.id);
  }

  const state = async (id: number) => (await db.sql`SELECT delivered, claimed_at FROM message_queue WHERE id = ${id}`)[0];

  /** The start of a channel: release claims, then set the old messages aside. */
  async function start(notify: (chat: string, text: string) => Promise<boolean>) {
    const mgr = new SessionManager({
      sql: db.sql, projectName: "demo", projectPath: "/p", channelSource: "local", botApiUrl: "", idleTimeoutMs: 0,
    });
    Object.assign(mgr, { sessionId, leaseAcquired: true });
    await mgr.releaseOrphanedClaims();
    return setAsideStaleMessages(db.sql, sessionId, notify);
  }

  test("months-old messages go to the operator, recent ones to Claude", async () => {
    const orphan = await queue("why does the channel drop", 109, true);
    const unclaimed = await queue("sonnet prices", 93, false);
    const recentOrphan = await queue("recent orphan", 1, true);
    const heldByWeeklyLimit = await queue("held all week", 7.2, false);
    const told: string[] = [];

    expect(await start(async (_chat, text) => { told.push(text); return true; })).toBe(2);

    expect(told).toHaveLength(1);
    expect(told[0].indexOf("why does the channel drop")).toBeLessThan(told[0].indexOf("sonnet prices"));
    for (const id of [orphan, unclaimed]) expect((await state(id)).delivered).toBe(true);
    for (const id of [recentOrphan, heldByWeeklyLimit]) {
      expect(await state(id)).toMatchObject({ delivered: false, claimed_at: null });
    }
  });

  test("a notice that cannot be sent keeps the message, away from the poller, for the next start", async () => {
    const id = await queue("old", STALE_MESSAGE_DAYS + 1, false);
    await start(async () => { throw new Error("offline"); });
    const held = await state(id);
    expect(held.delivered).toBe(false);
    expect(held.claimed_at).not.toBeNull();

    expect(await start(async () => true)).toBe(1);
    expect((await state(id)).delivered).toBe(true);
  });

  test("each chat hears only about its own messages", async () => {
    await queue("for a", 30, false, "-1");
    await queue("for b", 30, false, "-2");
    const told = new Map<string, string>();
    await start(async (chat, text) => { told.set(chat, text); return true; });
    expect(told.get("-1")).toContain("for a");
    expect(told.get("-1")).not.toContain("for b");
    expect(told.get("-2")).toContain("for b");
  });
});
