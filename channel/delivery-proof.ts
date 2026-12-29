/**
 * Records when Claude actually got a Telegram message, and when it was answered.
 *
 * `message_queue.delivered` means the notification was written to a pipe. Claude
 * Code confirms nothing and drops the event silently when the channel is not
 * loaded. The session transcript is the evidence: once a message is part of the
 * conversation, Claude Code writes it there with our `message_id`
 * (`utils/channel-sightings.ts`).
 *
 * A missing `seen_at` is therefore "not confirmed", not "lost": the transcript
 * may have moved, or a new release may write it differently. Nothing may resend
 * a message on the strength of a missing mark alone.
 *
 * Clearing the marks when a row goes back on the queue is the database's job, in
 * the trigger of migration 60, so that no re-queue path can forget it.
 */

import type postgres from "postgres";
import { channelLogger } from "../logger.ts";
import { sightings } from "../utils/channel-sightings.ts";
import { parseEntry, resolveTranscript, TranscriptTail, claudeConfigRoot } from "../utils/transcript-locate.ts";
import { TRANSCRIPT_STALE_MS } from "../utils/transcript-monitor.ts";
import { stat } from "node:fs/promises";
import { setTelegramReaction } from "./telegram.ts";

const POLL_MS = 2_000;
/** Polls that confirm nothing before asking whether the session moved to a new transcript. */
const RERESOLVE_AFTER = 5;
/** A message can wait hours behind a long turn. Past this it is not worth reading files for. */
const GIVE_UP_MS = 6 * 60 * 60_000;
/** How far back from the end a transcript is read on attaching. */
const LOOKBACK_BYTES = 4 * 1_048_576;
/** The database clock stamps restored rows, this machine's clock stamps the transcript. */
const RESTORE_SLACK_MS = 5_000;

interface Awaiting {
  rowId: number;
  chatId: string;
  messageId: string;
  /** The transcript may hold an earlier delivery of the same message; only entries from here on count. */
  handedAt: number;
  /** Seen, but not yet saved: kept so that a failed write is retried. */
  seenAt: Date | null;
}

export interface DeliveryProofContext {
  sql: postgres.Sql;
  projectPath: string;
  token: () => string | undefined;
  /** Where `~/.claude` is. For tests. */
  root?: string;
}

export class DeliveryProof {
  private readonly awaiting = new Map<string, Awaiting>();
  private tail: TranscriptTail | null = null;
  private fruitless = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly ctx: DeliveryProofContext) {}

  /** Whether a row can be recognised in the transcript at all. */
  static trackable(messageId: unknown): messageId is string {
    return typeof messageId === "string" && messageId !== "" && messageId !== "tool";
  }

  /** Start waiting for a message. Call before handing it over. */
  track(rowId: number, chatId: string, messageId: string, handedAt: number = Date.now()): void {
    this.awaiting.set(`${chatId}:${messageId}`, { rowId, chatId, messageId, handedAt, seenAt: null });
    this.schedule();
  }

  /** Stop waiting for a message whose hand-over failed. */
  forget(chatId: string, messageId: string): void {
    this.awaiting.delete(`${chatId}:${messageId}`);
  }

  /** Pick up what a previous channel process handed over and did not see confirmed. */
  async restore(sessionId: number): Promise<void> {
    const rows = await this.ctx.sql`
      SELECT id, chat_id, message_id, claimed_at FROM message_queue
      WHERE session_id = ${sessionId} AND delivered = true AND seen_at IS NULL
        AND claimed_at > now() - interval '6 hours'
    `;
    for (const row of rows) {
      if (!DeliveryProof.trackable(row.message_id)) continue;
      this.track(Number(row.id), String(row.chat_id), row.message_id, new Date(row.claimed_at).getTime() - RESTORE_SLACK_MS);
    }
  }

  /**
   * A reply reached the chat: everything Claude had seen there is answered.
   *
   * One reply can close several questions, and it cannot close one Claude has not
   * seen yet. Returns the Telegram ids of what it closed.
   */
  async markAnswered(sessionId: number, chatId: string): Promise<number[]> {
    try {
      await this.poll();
      const rows = await this.ctx.sql`
        UPDATE message_queue SET answered_at = now()
        WHERE session_id = ${sessionId} AND chat_id = ${chatId}
          AND seen_at IS NOT NULL AND answered_at IS NULL
        RETURNING message_id
      `;
      return rows.map((row) => Number(row.message_id)).filter((id) => Number.isInteger(id) && id > 0);
    } catch (err) {
      channelLogger.warn({ err, chatId }, "delivery proof: could not record the answer");
      return [];
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Read what the transcript gained. Overlapping calls share one pass. */
  poll(): Promise<void> {
    this.running ??= this.pass()
      .catch((err) => channelLogger.warn({ err }, "delivery proof: reading the transcript failed"))
      .finally(() => { this.running = null; });
    return this.running;
  }

  private schedule(): void {
    if (this.stopped || this.timer || this.awaiting.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll().then(() => this.schedule());
    }, POLL_MS);
  }

  private async pass(): Promise<void> {
    for (const [key, item] of this.awaiting) {
      if (Date.now() - item.handedAt < GIVE_UP_MS) continue;
      this.awaiting.delete(key);
      channelLogger.warn({ msgId: item.rowId, chatId: item.chatId }, "delivery proof: never confirmed, giving up");
    }
    if (this.awaiting.size === 0) {
      // Dropped rather than kept: the next message would otherwise start by
      // reading everything the session wrote in between.
      this.tail = null;
      return;
    }

    if (!this.tail || this.fruitless >= RERESOLVE_AFTER) await this.attach();
    let confirmed = false;
    for (const line of (await this.tail?.read()) ?? []) {
      if (!line.includes("<channel ")) continue;
      const entry = parseEntry(line);
      if (!entry) continue;
      for (const sighting of sightings(entry)) {
        if (sighting.stage !== "seen" || !sighting.timestamp) continue;
        const item = this.awaiting.get(`${sighting.chatId}:${sighting.messageId}`);
        const at = new Date(sighting.timestamp);
        if (!item || item.seenAt || !(at.getTime() >= item.handedAt)) continue;
        item.seenAt = at;
        confirmed = true;
      }
    }
    this.fruitless = confirmed ? 0 : this.fruitless + 1;
    await this.save();
  }

  private async attach(): Promise<void> {
    this.fruitless = 0;
    const path = await resolveTranscript(this.ctx.projectPath, this.ctx.root ?? claudeConfigRoot(), {
      maxAgeMs: TRANSCRIPT_STALE_MS,
    });
    if (!path || path === this.tail?.path) return;
    const size = (await stat(path).catch(() => null))?.size ?? 0;
    this.tail = await TranscriptTail.near(path, size - LOOKBACK_BYTES);
  }

  private async save(): Promise<void> {
    for (const [key, item] of this.awaiting) {
      if (!item.seenAt) continue;
      try {
        await this.ctx.sql`
          UPDATE message_queue SET seen_at = ${item.seenAt}
          WHERE id = ${item.rowId} AND claimed_at IS NOT NULL
        `;
      } catch (err) {
        channelLogger.warn({ err, msgId: item.rowId }, "delivery proof: could not save, will retry");
        continue;
      }
      // Handed over again while the write was in flight: that delivery needs its own proof.
      if (this.awaiting.get(key) === item) this.awaiting.delete(key);
      channelLogger.info({ msgId: item.rowId, chatId: item.chatId, afterMs: item.seenAt.getTime() - item.handedAt }, "delivery proof: seen by Claude");
      // ⚡ — Claude has the message (replaces 👀)
      const token = this.ctx.token();
      const telegramId = Number(item.messageId);
      if (token && Number.isInteger(telegramId) && telegramId > 0) {
        setTelegramReaction(token, item.chatId, telegramId, "⚡").catch(() => {});
      }
    }
  }
}
