/**
 * Messages too old to hand to Claude without asking.
 *
 * A queue row can outlive the conversation it belonged to: a channel that died
 * after claiming it, or a project that stayed stopped for months. On
 * 2026-12-30 the first start that released old claims delivered messages from
 * September, and one session began working on a three-month-old instruction.
 *
 * Such messages are taken off the queue and shown to the operator instead, who
 * can send them again. They are marked delivered only once that notice is out.
 */

import type postgres from "postgres";
import { channelLogger } from "../logger.ts";

/** A weekly usage limit can hold a queue for seven days, and those messages must still go out. */
export const STALE_MESSAGE_DAYS = 8;

const MAX_LISTED = 10;
const PREVIEW_CHARS = 150;

export interface StaleMessage {
  id: number;
  chat_id: string;
  content: string;
  created_at: Date | string;
}

export function staleNotice(rows: readonly StaleMessage[]): string {
  const lines = rows.slice(0, MAX_LISTED).map((r) => {
    const text = r.content.replace(/\s+/g, " ").trim();
    const preview = text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
    return `• ${new Date(r.created_at).toISOString().slice(0, 10)}: ${preview}`;
  });
  if (rows.length > MAX_LISTED) lines.push(`…и ещё ${rows.length - MAX_LISTED}`);
  return [
    `🗄 Не передал Claude старые сообщения (${rows.length}): они ждали в очереди больше ${STALE_MESSAGE_DAYS} дней.`,
    ...lines,
    "Если что-то ещё нужно, отправь заново.",
  ].join("\n");
}

/**
 * Take this session's stale messages off the queue. Returns how many there were.
 *
 * Call while holding the session lease and before the poller starts. The claim
 * keeps the rows away from the poller even when the notice cannot be sent; the
 * next start then tries again.
 */
export async function setAsideStaleMessages(
  sql: postgres.Sql,
  sessionId: number,
  notify: (chatId: string, text: string) => Promise<boolean>,
): Promise<number> {
  const rows = await sql<StaleMessage[]>`
    UPDATE message_queue SET claimed_at = now()
    WHERE session_id = ${sessionId} AND delivered = false
      AND created_at < now() - make_interval(days => ${STALE_MESSAGE_DAYS})
    RETURNING id, chat_id, content, created_at
  `;
  if (rows.length === 0) return 0;

  const byChat = new Map<string, StaleMessage[]>();
  for (const row of rows) byChat.set(row.chat_id, [...(byChat.get(row.chat_id) ?? []), row]);

  for (const [chatId, stale] of byChat) {
    stale.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    const ids = stale.map((r) => Number(r.id));
    const told = await notify(chatId, staleNotice(stale)).catch(() => false);
    if (!told) {
      channelLogger.warn({ sessionId, chatId, ids }, "stale messages held back, but the notice could not be sent");
      continue;
    }
    await sql`UPDATE message_queue SET delivered = true WHERE id = ANY(${ids})`;
    channelLogger.warn({ sessionId, chatId, ids }, "stale messages taken off the queue");
  }
  return rows.length;
}
