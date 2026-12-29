/**
 * Where an HTTP MCP `reply` lands.
 *
 * The tool resolved the forum topic only through the DB session bound to the
 * connection. A connection with no bound session sent no `message_thread_id`,
 * so the reply landed in General and nothing said so. The transport's declared
 * project (X-Helyx-Project) is now the second source, and in the forum chat
 * "no topic at all" is a refusal instead of a silent post to General.
 *
 * Runs against the run's own Postgres: the topic lookup is a real query.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import type { Bot } from "grammy";
import { sql } from "../../memory/db.ts";
import { executeTool } from "../../mcp/tools.ts";
import { sessionManager } from "../../sessions/manager.ts";
import { rememberTransportProject, forgetTransportProject } from "../../mcp/pending-expects.ts";
import { invalidateForumCache } from "../../bot/forum-cache.ts";
import { TEST_DATABASE_ENV } from "../preload.ts";

const describeWithDb = process.env[TEST_DATABASE_ENV] ? describe : describe.skip;

const FORUM_CHAT = "-100777000111";
const OTHER_CHAT = "-100777000222";
const BOUND_PATH = "/tmp/mcp-reply-topic/bound";
const DECLARED_PATH = "/tmp/mcp-reply-topic/declared";
const NO_TOPIC_PATH = "/tmp/mcp-reply-topic/no-topic";
const BOUND_TOPIC = 4101;
const DECLARED_TOPIC = 4202;

function fakeBot() {
  const rich: Array<Record<string, unknown>> = [];
  const plain: Array<{ chatId: number; extra: Record<string, unknown> }> = [];
  const bot = {
    api: {
      sendRichMessage: async (payload: Record<string, unknown>) => {
        rich.push(payload);
        return {};
      },
      sendMessage: async (chatId: number, _text: string, extra: Record<string, unknown>) => {
        plain.push({ chatId, extra });
        return {};
      },
    },
  } as unknown as Bot;
  return { bot, rich, plain };
}

describeWithDb("mcp reply topic resolution", () => {
  const clients: string[] = [];

  beforeAll(async () => {
    await sql`INSERT INTO bot_config (key, value) VALUES ('forum_chat_id', ${FORUM_CHAT})
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    for (const [path, topic] of [[BOUND_PATH, BOUND_TOPIC], [DECLARED_PATH, DECLARED_TOPIC], [NO_TOPIC_PATH, null]] as const) {
      await sql`INSERT INTO projects (path, name, tmux_session_name, forum_topic_id) VALUES (${path}, ${path}, ${path}, ${topic})
                ON CONFLICT (path) DO UPDATE SET forum_topic_id = EXCLUDED.forum_topic_id`;
    }
  });

  beforeEach(() => invalidateForumCache());

  afterAll(async () => {
    for (const c of clients) {
      forgetTransportProject(c);
      sessionManager.untrackTransport(c);
    }
    await sql`DELETE FROM sessions WHERE project_path LIKE '/tmp/mcp-reply-topic/%'`;
    await sql`DELETE FROM projects WHERE path LIKE '/tmp/mcp-reply-topic/%'`;
    await sql`DELETE FROM bot_config WHERE key = 'forum_chat_id' AND value = ${FORUM_CHAT}`;
    invalidateForumCache();
  });

  function client(name: string): string {
    const id = `mcp-reply-topic-${name}`;
    clients.push(id);
    sessionManager.trackTransport(id);
    return id;
  }

  test("AC1: a bound session still posts into its project's topic", async () => {
    const id = client("bound");
    await sessionManager.register(id, "bound", BOUND_PATH);
    const { bot, rich } = fakeBot();

    const result = await executeTool("reply", { chat_id: FORUM_CHAT, text: "hello", _clientId: id }, bot);

    expect(result.content[0]!.text).toContain("Sent to chat");
    expect(rich[0]!.message_thread_id).toBe(BOUND_TOPIC);
  });

  test("AC2: an unbound connection that declared its project posts into that project's topic", async () => {
    const id = client("declared");
    rememberTransportProject(id, DECLARED_PATH);
    const { bot, rich } = fakeBot();

    const result = await executeTool("reply", { chat_id: FORUM_CHAT, text: "hello", _clientId: id }, bot);

    expect(result.content[0]!.text).toContain("Sent to chat");
    expect(rich[0]!.message_thread_id).toBe(DECLARED_TOPIC);
  });

  test("AC2: the plain-send fallback carries the declared topic too", async () => {
    const id = client("declared-plain");
    rememberTransportProject(id, DECLARED_PATH);
    const plain: Array<Record<string, unknown>> = [];
    const bot = {
      api: {
        sendRichMessage: async () => {
          throw new Error("rich message not supported");
        },
        sendMessage: async (_c: number, _t: string, extra: Record<string, unknown>) => {
          plain.push(extra);
          return {};
        },
      },
    } as unknown as Bot;

    await executeTool("reply", { chat_id: FORUM_CHAT, text: "hello", _clientId: id }, bot);

    expect(plain.length).toBeGreaterThan(0);
    expect(plain[0]!.message_thread_id).toBe(DECLARED_TOPIC);
  });

  test("AC3: unbound with no declared project is refused in the forum chat and nothing is sent", async () => {
    const id = client("anonymous");
    const { bot, rich, plain } = fakeBot();

    const result = await executeTool("reply", { chat_id: FORUM_CHAT, text: "hello", _clientId: id }, bot);

    expect(result.content[0]!.text).toContain("not sent");
    expect(result.content[0]!.text).toContain("X-Helyx-Project");
    expect(rich.length).toBe(0);
    expect(plain.length).toBe(0);
  });

  test("AC3: a declared project that has no forum topic is refused the same way", async () => {
    const id = client("no-topic");
    rememberTransportProject(id, NO_TOPIC_PATH);
    const { bot, rich, plain } = fakeBot();

    const result = await executeTool("reply", { chat_id: FORUM_CHAT, text: "hello", _clientId: id }, bot);

    expect(result.content[0]!.text).toContain("not sent");
    expect(rich.length).toBe(0);
    expect(plain.length).toBe(0);
  });

  test("AC4: a chat that is not the forum chat is sent as before, with no topic", async () => {
    const id = client("other-chat");
    const { bot, rich } = fakeBot();

    const result = await executeTool("reply", { chat_id: OTHER_CHAT, text: "hello", _clientId: id }, bot);

    expect(result.content[0]!.text).toContain("Sent to chat");
    expect(rich.length).toBe(1);
    expect(rich[0]!.message_thread_id).toBeUndefined();
  });
});
