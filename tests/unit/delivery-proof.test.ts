import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeliveryProof } from "../../channel/delivery-proof.ts";
import { checkUnansweredMessages } from "../../scripts/supervisor.ts";
import { requeueUnansweredForProject } from "../../services/requeue-on-stop.ts";
import { FakeSql } from "../fixtures/fake-sql.ts";
import { installFakeFetch, type FakeFetch } from "../fixtures/fake-fetch.ts";
import { databaseAvailable, provisionTestDatabase, type TestDatabase } from "../fixtures/test-db.ts";

const PROJECT = "/p/demo";
const CHAT = "-100";
const SEEN = "UPDATE message_queue SET seen_at";

const tag = (id: string) => `<channel source="helyx-channel" chat_id="${CHAT}" user="op" message_id="${id}">\nhi\n</channel>`;
const line = (entry: object) => `${JSON.stringify({ cwd: PROJECT, ...entry })}\n`;
const idle = (id: string, at: number) =>
  line({ type: "user", isMeta: true, origin: { kind: "channel" }, timestamp: new Date(at).toISOString(), message: { content: tag(id) } });
const midTurn = (id: string, at: number) =>
  line({ type: "attachment", timestamp: new Date(at).toISOString(), attachment: { type: "queued_command", prompt: tag(id) } });
const waiting = (id: string, at: number) =>
  line({ type: "queue-operation", operation: "enqueue", timestamp: new Date(at).toISOString(), content: tag(id) });

let root: string;
let transcript: string;
let http: FakeFetch;
let restoreFetch: () => void;
const open: DeliveryProof[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "delivery-proof-"));
  await mkdir(join(root, "projects", "demo"), { recursive: true });
  transcript = join(root, "projects", "demo", "a.jsonl");
  await writeFile(transcript, line({ type: "mode" }));
  ({ http, restore: restoreFetch } = installFakeFetch());
  http.program("api.telegram.org", { json: { ok: true, result: true } });
});

afterEach(async () => {
  for (const proof of open.splice(0)) proof.stop();
  restoreFetch();
  await rm(root, { recursive: true, force: true });
});

function proofOn(sql: unknown): DeliveryProof {
  const proof = new DeliveryProof({ sql: sql as never, projectPath: PROJECT, token: () => "t", root });
  open.push(proof);
  return proof;
}

describe("seeing a message", () => {
  for (const [name, entry] of [["an idle session", idle], ["a session mid-turn", midTurn]] as const) {
    test(`${name} records it, once, with ⚡`, async () => {
      const db = new FakeSql();
      const proof = proofOn(db.sql);
      proof.track(7, CHAT, "42");
      await proof.poll();
      expect(db.count(SEEN)).toBe(0);
      expect(http.count("setMessageReaction")).toBe(0);

      await appendFile(transcript, entry("42", Date.now()));
      await proof.poll();
      await proof.poll();

      expect(db.matching(SEEN).map((q) => q.values[1])).toEqual([7]);
      await Bun.sleep(50); // the reaction is not awaited
      expect(http.count("setMessageReaction")).toBe(1);
    });
  }

  test("waiting in Claude Code's own queue is not seen", async () => {
    const db = new FakeSql();
    const proof = proofOn(db.sql);
    proof.track(7, CHAT, "42");
    await appendFile(transcript, waiting("42", Date.now()));
    await proof.poll();
    expect(db.count(SEEN)).toBe(0);
  });

  test("the record of an earlier delivery does not confirm this one", async () => {
    await appendFile(transcript, idle("42", Date.now() - 600_000));
    const db = new FakeSql();
    const proof = proofOn(db.sql);
    proof.track(7, CHAT, "42");
    await proof.poll();
    expect(db.count(SEEN)).toBe(0);
  });

  test("a failed write is retried although the line has been read", async () => {
    const db = new FakeSql();
    db.programSequence(SEEN, [{ error: new Error("connection reset") }, { rows: [] }]);
    const proof = proofOn(db.sql);
    proof.track(7, CHAT, "42");
    await appendFile(transcript, idle("42", Date.now()));
    await proof.poll();
    await proof.poll();
    await proof.poll();
    expect(db.count(SEEN)).toBe(2);
  });

  test("the session moving to a new transcript is followed", async () => {
    const db = new FakeSql();
    const proof = proofOn(db.sql);
    proof.track(7, CHAT, "42");
    await proof.poll();
    await Bun.sleep(10);
    await writeFile(join(root, "projects", "demo", "b.jsonl"), idle("42", Date.now()));
    for (let i = 0; i < 6; i++) await proof.poll();
    expect(db.count(SEEN)).toBe(1);
  });
});

const availability = await databaseAvailable();
const describeWithDb = availability.available ? describe : describe.skip;

describeWithDb("the marks, against a real database", () => {
  let db: TestDatabase;
  let projectId: number;
  let sessionId: number;

  beforeAll(async () => { db = await provisionTestDatabase(); });
  afterAll(async () => { await db?.drop(); });

  beforeEach(async () => {
    await db.sql`DELETE FROM message_queue`;
    await db.sql`DELETE FROM messages`;
    await db.sql`DELETE FROM sessions WHERE id <> 0`;
    await db.sql`DELETE FROM projects`;
    const [project] = await db.sql`
      INSERT INTO projects (name, path, tmux_session_name) VALUES ('demo', ${PROJECT}, 'demo') RETURNING id`;
    projectId = project!.id;
    const [session] = await db.sql`
      INSERT INTO sessions (name, project, project_path, project_id, client_id, source, status)
      VALUES ('demo', 'demo', ${PROJECT}, ${projectId}, 'c1', 'remote', 'active') RETURNING id`;
    sessionId = session!.id;
  });

  async function delivered(messageId: string): Promise<number> {
    const [row] = await db.sql`
      INSERT INTO message_queue (session_id, chat_id, from_user, content, message_id, delivered, claimed_at)
      VALUES (${sessionId}, ${CHAT}, 'u', 'question', ${messageId}, true, now()) RETURNING id`;
    return Number(row!.id);
  }
  const row = async (messageId: string) => (await db.sql`SELECT * FROM message_queue WHERE message_id = ${messageId}`)[0]!;

  test("a reply answers what was seen and leaves what was not", async () => {
    const proof = proofOn(db.sql);
    proof.track(await delivered("1"), CHAT, "1");
    proof.track(await delivered("2"), CHAT, "2");
    proof.track(await delivered("3"), CHAT, "3");
    await appendFile(transcript, idle("1", Date.now()) + midTurn("2", Date.now()));

    expect((await proof.markAnswered(sessionId, CHAT)).sort()).toEqual([1, 2]);
    expect((await row("1")).answered_at).not.toBeNull();
    expect((await row("3")).seen_at).toBeNull();
    expect((await row("3")).answered_at).toBeNull();
    expect(await proof.markAnswered(sessionId, CHAT)).toEqual([]);
  });

  test("a restarted channel still confirms what its predecessor handed over", async () => {
    await delivered("1");
    const proof = proofOn(db.sql);
    await proof.restore(sessionId);
    await appendFile(transcript, idle("1", Date.now()));
    await proof.poll();
    expect((await row("1")).seen_at).not.toBeNull();
  });

  test("going back on the queue clears both marks", async () => {
    await delivered("1");
    await db.sql`UPDATE message_queue SET seen_at = now(), answered_at = now()`;
    await db.sql`UPDATE message_queue SET delivered = true`;
    expect((await row("1")).seen_at).not.toBeNull();
    await db.sql`UPDATE message_queue SET delivered = false, claimed_at = NULL`;
    expect(await row("1")).toMatchObject({ seen_at: null, answered_at: null });
  });

  test("stopping a project returns a seen question whose chat only got an earlier answer", async () => {
    await delivered("1");
    await delivered("2");
    await db.sql`INSERT INTO messages (session_id, chat_id, role, content) VALUES (${sessionId}, ${CHAT}, 'assistant', 'done')`;
    await db.sql`UPDATE message_queue SET seen_at = now()`;
    await db.sql`UPDATE message_queue SET answered_at = now() WHERE message_id = '1'`;

    expect(await requeueUnansweredForProject(db.sql, projectId)).toBe(1);
    expect((await row("1")).delivered).toBe(true);
    expect((await row("2")).delivered).toBe(false);
  });

  test("the supervisor re-sends an unanswered question once", async () => {
    await delivered("1");
    await db.sql`
      INSERT INTO messages (session_id, chat_id, role, content, created_at)
      VALUES (${sessionId}, ${CHAT}, 'user', 'question', now() - interval '10 minutes')`;
    await checkUnansweredMessages(db.sql);
    expect((await row("1")).delivered).toBe(false);

    // Delivered again, and the ten-minute window has passed.
    await db.sql`UPDATE message_queue SET delivered = true, claimed_at = now()`;
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60_000;
    try {
      await checkUnansweredMessages(db.sql);
    } finally {
      Date.now = realNow;
    }
    expect((await row("1")).delivered).toBe(true);
  });
});
