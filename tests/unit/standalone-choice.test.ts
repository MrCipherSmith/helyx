/**
 * Session 0 is only standalone mode when someone chose it.
 *
 * Runs against the database `tests/preload.ts` provisions, and skips when none
 * is reachable.
 */
import { describe, expect, test } from "bun:test";
import { sql } from "../../memory/db.ts";
import { sessionManager } from "../../sessions/manager.ts";
import { deleteSessionCascade } from "../../sessions/delete.ts";
import { routeMessage } from "../../sessions/router.ts";
import { uniqueName } from "../fixtures/unique.ts";

const mode = async (chat: string) => (await routeMessage(chat)).mode;

describe.skipIf(!process.env.HELYX_TEST_DATABASE)("a private chat", () => {
  test("reaches the LLM only after /standalone, and only until a session is picked", async () => {
    const chat = uniqueName("chat");
    expect(await mode(chat)).toBe("unselected");

    await sessionManager.switchSession(chat, 0);
    await sessionManager.switchSession(chat, 0);
    expect(await mode(chat)).toBe("standalone");
    expect(await mode(uniqueName("chat"))).toBe("unselected");

    const session = await sessionManager.register(uniqueName("client"), "s", `/tmp/${uniqueName("p")}`);
    await sessionManager.switchSession(chat, session.id);
    expect(await mode(chat)).toBe("cli");

    await deleteSessionCascade(session.id);
    expect(await mode(chat)).toBe("unselected");
  });

  test("parked on session 0 by an older version has to choose again", async () => {
    const chat = uniqueName("chat");
    await sql`INSERT INTO chat_sessions (chat_id, active_session_id) VALUES (${chat}, 0)`;
    expect(await mode(chat)).toBe("unselected");
  });
});
