/**
 * One message in the morning: who is waiting for the operator, then what the
 * projects answered while they were away.
 *
 * The wait comes first because it is the only part that asks for anything, and
 * the first line is what a phone shows without opening the chat.
 *
 * A request that timed out still counts as waiting. A permission is denied after
 * ten minutes and a question expires in about as long, so by morning no request
 * from the night is open. Reading only open rows would report "nobody" on
 * exactly the nights that matter. It stops counting once the operator has
 * written to that session.
 *
 * There is no cost here on purpose: see the note in `utils/claude-usage.ts`
 * about output tokens.
 */

import type postgres from "postgres";
import { escapeHtml } from "../utils/html.ts";
import { limitedSessions, limitLabel, resetLabel, type LimitedSession } from "./limit-marker.ts";
import { PERMISSION_STALE_AFTER_MS } from "./permission-service.ts";

export const DIGEST_SENT_KEY = "morning_digest_sent";
export const DEFAULT_DIGEST_AT = "09:00";

/** After this long past the set time, today's digest is skipped, not sent late. */
export const LATE_LIMIT_MIN = 6 * 60;

/** A weekend has to fit, and an ignored request must not be repeated for ever. */
const WAIT_LOOKBACK_HOURS = 72;
const ANSWER_LOOKBACK_HOURS = 24;

const MAX_PROJECTS = 12;
const PREVIEW_CHARS = 100;

export interface Wait {
  project: string;
  kind: "question" | "permission";
  /** Still answerable, as opposed to timed out. */
  open: boolean;
  text: string;
  at: Date;
  chatId: string;
  messageId: number | null;
}

export interface Answers {
  project: string;
  count: number;
  last: string;
}

/** `null` means the query failed, which must not read as "none". */
export interface Digest {
  waits: Wait[] | null;
  answers: Answers[] | null;
  limited: LimitedSession[];
}

/** A daily time such as `MORNING_DIGEST_AT`, as `HH:MM`, or null when it is off. */
export function digestTime(
  raw: string | undefined,
  fallback: string = DEFAULT_DIGEST_AT,
  name = "MORNING_DIGEST_AT",
): string | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return fallback;
  if (["off", "false", "no", "0", "none"].includes(value)) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (match && Number(match[1]) < 24 && Number(match[2]) < 60) return `${match[1]!.padStart(2, "0")}:${match[2]}`;
  console.warn(`[supervisor] ${name}="${raw}" is not HH:MM or "off", using ${fallback}`);
  return fallback;
}

/** Whether the clock is inside the sending window, in host time. */
export function digestDue(at: string, now: Date): boolean {
  const [hours, minutes] = at.split(":").map(Number);
  const late = now.getHours() * 60 + now.getMinutes() - (hours! * 60 + minutes!);
  return late >= 0 && late < LATE_LIMIT_MIN;
}

function localDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Take today's turn for a daily job. False when it was already taken.
 *
 * In the database, so a daemon restart cannot run the same day twice.
 */
export async function claimToday(sql: postgres.Sql, key: string, now: Date): Promise<boolean> {
  const claimed = await sql`
    INSERT INTO bot_config (key, value) VALUES (${key}, ${localDate(now)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
      WHERE bot_config.value <> EXCLUDED.value
    RETURNING key
  `;
  return claimed.length > 0;
}

export interface DigestDeps {
  sql: postgres.Sql;
  /** From `digestTime`; null when the digest is off. */
  at: string | null;
  now: Date;
  /** False when Telegram did not accept the message. */
  send: (text: string) => Promise<boolean>;
}

/** Send today's digest if it is due and has not been sent. True when it was. */
export async function sendMorningDigest({ sql, at, now, send }: DigestDeps): Promise<boolean> {
  if (!at || !digestDue(at, now)) return false;

  // Claimed before sending, so two ticks cannot both send.
  if (!(await claimToday(sql, DIGEST_SENT_KEY, now))) return false;

  let sent = false;
  try {
    sent = await send(renderDigest(await collectDigest(sql, now), now));
  } finally {
    // Given back on failure, so the next tick tries again.
    if (!sent) await sql`DELETE FROM bot_config WHERE key = ${DIGEST_SENT_KEY} AND value = ${localDate(now)}`;
  }
  return sent;
}

export async function collectDigest(sql: postgres.Sql, now: Date): Promise<Digest> {
  const failed = (what: string) => (err: any) => {
    console.error(`[morning-digest] could not read ${what}: ${err?.message ?? err}`);
    return null;
  };
  const [waits, answers, limited] = await Promise.all([
    collectWaits(sql, now).catch(failed("waiting requests")),
    collectAnswers(sql, now).catch(failed("answers")),
    limitedSessions(sql, now.getTime()),
  ]);
  return { waits, answers, limited };
}

async function collectWaits(sql: postgres.Sql, now: Date): Promise<Wait[]> {
  const since = new Date(now.getTime() - WAIT_LOOKBACK_HOURS * 3_600_000);
  const openSince = new Date(now.getTime() - PERMISSION_STALE_AFTER_MS);

  const [questions, permissions] = await Promise.all([
    sql`
      SELECT COALESCE(s.project, s.name) AS project, q.questions, q.chat_id, q.message_ids, q.created_at,
             (q.expired_at IS NULL AND q.created_at > ${openSince}) AS open
      FROM question_requests q
      JOIN sessions s ON s.id = q.session_id
      WHERE q.answered_at IS NULL
        AND q.created_at > ${since}
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.session_id = q.session_id AND m.role = 'user' AND m.created_at > q.created_at
        )
    `,
    // A request answered in the terminal is archived while still 'pending'.
    sql`
      SELECT COALESCE(s.project, s.name) AS project, p.tool_name, p.description, p.chat_id, p.message_id, p.created_at,
             (p.status = 'pending' AND p.created_at > ${openSince}) AS open
      FROM permission_requests p
      JOIN sessions s ON s.id = p.session_id
      WHERE p.response IS NULL
        AND (p.status = 'expired' OR (p.status = 'pending' AND p.archived_at IS NULL))
        AND p.created_at > ${since}
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.session_id = p.session_id AND m.role = 'user' AND m.created_at > p.created_at
        )
    `,
  ]);

  const waits: Wait[] = [];
  for (const row of questions) {
    const asked = Array.isArray(row.questions) ? row.questions : [];
    const ids = Array.isArray(row.message_ids) ? row.message_ids : [];
    waits.push({
      project: String(row.project ?? "unknown"),
      kind: "question",
      open: Boolean(row.open),
      text: String(asked[0]?.question ?? ""),
      at: row.created_at,
      chatId: String(row.chat_id),
      messageId: ids.find((id: unknown) => typeof id === "number") ?? null,
    });
  }
  for (const row of permissions) {
    // The description starts with the tool name on a line of its own.
    const lines = String(row.description ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    const detail = lines[0] === row.tool_name ? lines[1] : lines[0];
    waits.push({
      project: String(row.project ?? "unknown"),
      kind: "permission",
      open: Boolean(row.open),
      text: detail ? `${row.tool_name}: ${detail}` : String(row.tool_name),
      at: row.created_at,
      chatId: String(row.chat_id),
      messageId: row.message_id === null ? null : Number(row.message_id),
    });
  }
  return waits;
}

async function collectAnswers(sql: postgres.Sql, now: Date): Promise<Answers[]> {
  const since = new Date(now.getTime() - ANSWER_LOOKBACK_HOURS * 3_600_000);
  const rows = await sql`
    SELECT COALESCE(s.project, s.name) AS project,
           COUNT(*)::int AS count,
           LEFT((array_agg(m.content ORDER BY m.created_at DESC, m.id DESC))[1], 1000) AS last
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    WHERE m.role = 'assistant' AND m.session_id <> 0 AND m.created_at > ${since}
    GROUP BY 1
    ORDER BY MAX(m.created_at) DESC
  `;
  return rows.map((r) => ({
    project: String(r.project ?? "unknown"),
    count: Number(r.count),
    last: String(r.last ?? ""),
  }));
}

/** The first line with words in it, without Markdown marks, cut to fit. */
function preview(text: string): string {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^[#>\-*\s]+/, "").replace(/[*`]/g, "").trim())
    .find((l) => /[\p{L}\p{N}]/u.test(l)) ?? "";
  const chars = [...line];
  return chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS - 1).join("").trimEnd()}…` : line;
}

function ago(at: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - at.getTime()) / 60_000));
  if (minutes < 60) return `${minutes} мин назад`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} ч назад` : `${Math.round(hours / 24)} дн назад`;
}

/** A link to the request itself. Only supergroup messages have one. */
function messageLink(wait: Wait): string | null {
  if (!wait.messageId || !wait.chatId.startsWith("-100")) return null;
  return `https://t.me/c/${wait.chatId.slice(4)}/${wait.messageId}`;
}

function waitLine(items: Wait[], now: Date): string {
  const wait = items[0]!;
  const what = wait.kind === "question"
    ? (wait.open ? "вопрос" : "вопрос остался без ответа")
    : (wait.open ? "нужно разрешение" : "разрешение отклонено по таймауту");
  const link = messageLink(wait);
  const label = link ? `<a href="${link}">${what}</a>` : what;
  const text = preview(wait.text);
  const more = items.length > 1 ? ` (и ещё ${items.length - 1})` : "";
  return `• <b>${escapeHtml(wait.project)}</b>: ${label}, ${ago(wait.at, now)}${more}${text ? `\n  <i>${escapeHtml(text)}</i>` : ""}`;
}

/** The first `MAX_PROJECTS` lines, and how many were left out. */
function capped(lines: string[]): string[] {
  if (lines.length <= MAX_PROJECTS) return lines;
  return [...lines.slice(0, MAX_PROJECTS), `…и ещё ${lines.length - MAX_PROJECTS}`];
}

export function renderDigest(digest: Digest, now: Date): string {
  const parts: string[] = [];

  if (digest.waits === null) {
    parts.push("⚠️ <b>Не удалось проверить, кто тебя ждёт</b>");
  } else if (digest.waits.length === 0) {
    parts.push("✅ <b>Тебя никто не ждёт</b>");
  } else {
    // Answerable ones first, then the newest.
    const sorted = [...digest.waits].sort(
      (a, b) => Number(b.open) - Number(a.open) || b.at.getTime() - a.at.getTime(),
    );
    const byProject = Map.groupBy(sorted, (w) => w.project);
    const names = [...byProject.keys()];
    const shown = names.slice(0, MAX_PROJECTS).map(escapeHtml).join(", ");
    parts.push(
      `⏳ <b>Тебя ждут: ${shown}${names.length > MAX_PROJECTS ? "…" : ""}</b>`,
      ...capped([...byProject.values()].map((items) => waitLine(items, now))),
    );
  }

  if (digest.limited.length > 0) {
    parts.push(
      "",
      "⛔ <b>Стоят на лимите</b>",
      ...capped(digest.limited.map(
        (l) => `• <b>${escapeHtml(l.project)}</b>: ${escapeHtml(limitLabel(l.limit.kind))}, ${resetLabel(l.limit.resetsAt)}`,
      )),
    );
  }

  parts.push("");
  if (digest.answers === null) {
    parts.push("⚠️ Не удалось прочитать ответы за сутки");
  } else if (digest.answers.length === 0) {
    parts.push("За сутки ответов от проектов не было");
  } else {
    parts.push(
      "📬 <b>Ответы за сутки</b>",
      ...capped(digest.answers.map((a) => {
        const text = preview(a.last);
        return `• <b>${escapeHtml(a.project)}</b>: ${a.count}${text ? `, последний: <i>${escapeHtml(text)}</i>` : ""}`;
      })),
    );
  }

  return parts.join("\n");
}
