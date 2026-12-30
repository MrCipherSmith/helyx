import type postgres from "postgres";
import { isRequeued, markRequeued } from "../utils/requeue.ts";

/** Older than this, a delivered message is history rather than work in flight. */
const IN_FLIGHT_MINUTES = 30;

/**
 * Return a stopped project's unanswered messages to its queue.
 *
 * `delivered` only says a message was written to Claude's pipe. Resetting every
 * recently delivered row handed finished instructions to the next session a
 * second time, so a message counts as in flight only when no reply was stored
 * for its chat after it was handed over. `claimed_at` is that moment;
 * `created_at` is not, because a message can wait in the queue while the one
 * before it is being answered.
 *
 * The marker tells Claude the message may have been partly acted on.
 */
export async function requeueUnansweredForProject(sql: postgres.Sql, projectId: number): Promise<number> {
  const rows = await sql`
    SELECT mq.id, mq.content
    FROM message_queue mq
    JOIN sessions s ON s.id = mq.session_id
    WHERE s.project_id = ${projectId}
      AND s.source = 'remote'
      AND mq.delivered = true
      AND mq.forwarded_at IS NULL
      AND mq.created_at > NOW() - make_interval(mins => ${IN_FLIGHT_MINUTES})
      AND mq.answered_at IS NULL
      -- Seen and not marked answered is unanswered, whatever was said in the chat
      -- meanwhile: a reply sent before Claude saw this message was about another.
      -- Without that proof, any reply after the hand-over counts, as before.
      AND (mq.seen_at IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM messages m
        WHERE m.session_id = mq.session_id
          AND m.chat_id = mq.chat_id
          AND m.role = 'assistant'
          AND m.created_at > COALESCE(mq.claimed_at, mq.created_at)
      ))
    ORDER BY mq.created_at
  `;

  for (const row of rows) {
    const content = String(row.content ?? "");
    const marked = isRequeued(content)
      ? content
      : markRequeued(
          content,
          "Re-queued — the project was stopped before a reply. Check what is already done before repeating any step.",
        );
    await sql`
      UPDATE message_queue SET delivered = false, claimed_at = NULL, content = ${marked}
      WHERE id = ${row.id}
    `;
  }
  return rows.length;
}
