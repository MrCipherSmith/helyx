/**
 * The daily cleanup of what agents leave in projects.
 *
 * What `utils/workspace-scan.ts` calls safe is deleted and reported. Everything
 * else becomes one card with two buttons per folder, and is deleted only after
 * a tap. The tap arrives in the bot, which cannot reach the folders; the bot
 * records it and queues a command, and the daemon checks the folder again
 * before deleting: an approval covers what the operator was shown.
 */

import { existsSync } from "node:fs";
import type postgres from "postgres";
import { escapeHtml } from "../utils/html.ts";
import { cleanupCallbackData } from "../utils/supervisor-callbacks.ts";
import {
  changedSince,
  formatSize,
  pathsInUse,
  removeCandidate,
  scanProject,
  shownPath,
  sizeKb,
  type Candidate,
  type CandidateKind,
} from "../utils/workspace-scan.ts";
import { claimToday, digestDue } from "./morning-digest.ts";

export const CLEANUP_RAN_KEY = "workspace_cleanup_ran";
/** After the morning digest, and at an hour when a question can be answered. */
export const DEFAULT_CLEANUP_AT = "09:30";

/** Questions in one card. The rest wait for the next day. */
export const MAX_QUESTIONS = 10;
const MAX_LISTED = 20;
const KEEP_DAYS = 30;
const RETENTION_DAYS = 90;

type Keyboard = Array<Array<{ text: string; callback_data: string }>>;
type RequestStatus = "open" | "approved" | "removed" | "kept" | "changed" | "failed" | "gone";

export interface CleanupRequest {
  id: number;
  kind: CandidateKind;
  project: string;
  repo: string;
  path: string;
  reasons: string;
  head: string;
  size_kb: string | number;
  seen_at: Date;
  status: RequestStatus;
  chat_id: string | null;
  message_id: string | number | null;
}

export interface Removed {
  item: Candidate;
  kb: number;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function itemLabel(item: { project: string; repo: string; path: string }, kb: number): string {
  return `<b>${escapeHtml(cut(item.project, 40))}</b>: <code>${escapeHtml(cut(shownPath(item), 120))}</code>, ${formatSize(kb)}`;
}

const STATUS_LINE: Record<Exclude<RequestStatus, "open">, string> = {
  approved: "⏳ удаляю",
  removed: "✅ удалено",
  kept: `📌 оставлено, спрошу снова через ${KEEP_DAYS} дней`,
  changed: "⚠️ не удалено: с момента вопроса в ней что-то изменилось или в ней работают",
  failed: "❌ удалить не получилось, причина в логе admin-daemon",
  gone: "✅ этой папки уже нет",
};

export function renderCleanupCard(card: CleanupRequest[]): string {
  const lines = card.map((r, i) => {
    const note = r.status === "open" ? escapeHtml(cut(r.reasons, 220)) : STATUS_LINE[r.status];
    return `${i + 1}. ${itemLabel(r, Number(r.size_kb))}\n   ${note}`;
  });
  const open = card.some((r) => r.status === "open");
  return [
    open ? "🧹 <b>Удалить эти папки?</b> Сам не стал, есть сомнения." : "🧹 <b>Уборка: ответы получены</b>",
    "",
    ...lines,
    ...(open ? ["", "Удаление нельзя отменить."] : []),
  ].join("\n");
}

export function cleanupKeyboard(card: CleanupRequest[]): Keyboard {
  return card.flatMap((r, i) => (r.status !== "open" ? [] : [[
    { text: `🗑 Удалить ${i + 1}`, callback_data: cleanupCallbackData("cleanup_rm", r.id) },
    { text: `📌 Оставить ${i + 1}`, callback_data: cleanupCallbackData("cleanup_keep", r.id) },
  ]]));
}

export function renderRemoved(removed: Removed[]): string {
  const total = removed.reduce((sum, r) => sum + r.kb, 0);
  return [
    `🧹 <b>Уборка: удалено ${removed.length}, освобождено ${formatSize(total)}</b>`,
    "",
    ...removed.slice(0, MAX_LISTED).map((r) => `• ${itemLabel(r.item, r.kb)}`),
    ...(removed.length > MAX_LISTED ? [`…и ещё ${removed.length - MAX_LISTED}`] : []),
  ].join("\n");
}

/** Where a message went, or null when Telegram did not take it. */
export type Post = (text: string, keyboard?: Keyboard) => Promise<{ chatId: string; messageId: number } | null>;
export type Edit = (chatId: string, messageId: number, text: string, keyboard: Keyboard) => Promise<void>;

export interface CleanupDeps {
  sql: postgres.Sql;
  /** The helyx checkout, which is never a candidate. */
  ownDir: string;
  now: Date;
  post: Post;
  edit: Edit;
}

export async function cardOf(sql: postgres.Sql, request: CleanupRequest): Promise<CleanupRequest[]> {
  if (!request.message_id) return [request];
  return await sql<CleanupRequest[]>`
    SELECT * FROM cleanup_requests
    WHERE chat_id = ${request.chat_id} AND message_id = ${request.message_id} ORDER BY id
  `;
}

/** Close a request and redraw the card it is on. */
async function settle({ sql, edit }: Pick<CleanupDeps, "sql" | "edit">, id: number, status: RequestStatus): Promise<void> {
  const [row] = await sql<CleanupRequest[]>`
    UPDATE cleanup_requests SET status = ${status}, decided_at = now() WHERE id = ${id} RETURNING *
  `;
  if (!row?.chat_id || !row.message_id) return;
  const card = await cardOf(sql, row);
  await edit(row.chat_id, Number(row.message_id), renderCleanupCard(card), cleanupKeyboard(card)).catch(() => {});
}

/** Run today's cleanup if it is due and has not run. True when it ran. */
export async function runDailyCleanup(at: string | null, deps: CleanupDeps): Promise<boolean> {
  if (!at || !digestDue(at, deps.now) || !(await claimToday(deps.sql, CLEANUP_RAN_KEY, deps.now))) return false;
  await cleanWorkspaces(deps);
  return true;
}

export async function cleanWorkspaces(deps: CleanupDeps): Promise<{ removed: Removed[]; asked: number }> {
  const { sql, ownDir, now, post } = deps;

  await sql`
    DELETE FROM cleanup_requests
    WHERE status NOT IN ('open', 'approved') AND created_at < now() - make_interval(days => ${RETENTION_DAYS})
  `;
  // Read first: without this table nothing could be asked, so nothing is deleted either.
  const quiet = await sql<{ id: number; path: string; status: RequestStatus }[]>`
    SELECT id, path, status FROM cleanup_requests
    WHERE status IN ('open', 'approved')
       OR (status = 'kept' AND decided_at > now() - make_interval(days => ${KEEP_DAYS}))
  `;
  for (const row of quiet) {
    if (row.status === "open" && !existsSync(row.path)) await settle(deps, row.id, "gone");
  }

  const projects = await sql<{ name: string; path: string }[]>`SELECT name, path FROM projects ORDER BY name`;
  if (!projects.some((p) => p.path === ownDir)) projects.push({ name: "helyx", path: ownDir });
  const inUse = await pathsInUse(sql, ownDir);

  const onProblem = (path: string, message: string) => console.error(`[cleanup] ${path}: ${message}`);
  const removed: Removed[] = [];
  const questions: Candidate[] = [];
  // Two projects can be folders of one repository and list the same worktrees.
  const seen = new Set<string>();

  for (const project of projects) {
    try {
      for await (const item of scanProject({ project: project.name, path: project.path, inUse, now: now.getTime(), onProblem })) {
        if (seen.has(item.path)) continue;
        seen.add(item.path);
        const answered = quiet.find((q) => q.path === item.path);
        // "Keep" outranks the rules, and an approval already has its own command.
        if (answered && answered.status !== "open") continue;
        if (item.verdict === "ask") {
          if (!answered) questions.push(item);
          continue;
        }
        const kb = await sizeKb(item.path);
        if (answered) {
          // The operator may have pressed "keep" since the list was read.
          const [open] = await sql`SELECT id FROM cleanup_requests WHERE id = ${answered.id} AND status = 'open'`;
          if (!open) continue;
        }
        try {
          await removeCandidate(item, false);
        } catch (err: any) {
          onProblem(item.path, `not deleted: ${err?.message ?? err}`);
          continue;
        }
        console.log(`[cleanup] deleted ${item.kind} ${item.path} (${kb} KB${item.head ? `, HEAD ${item.head}` : ""})`);
        removed.push({ item, kb });
        if (answered) await settle(deps, answered.id, "removed");
      }
    } catch (err: any) {
      onProblem(project.path, err?.message ?? String(err));
    }
  }

  if (removed.length > 0) await post(renderRemoved(removed)).catch((err) => onProblem("report", String(err)));
  const asked = await ask(deps, questions.slice(0, MAX_QUESTIONS));
  return { removed, asked };
}

async function ask({ sql, now, post }: CleanupDeps, questions: Candidate[]): Promise<number> {
  if (questions.length === 0) return 0;
  const card: CleanupRequest[] = [];
  for (const q of questions) {
    const [row] = await sql<CleanupRequest[]>`
      INSERT INTO cleanup_requests (kind, project, repo, path, reasons, head, size_kb, seen_at)
      VALUES (${q.kind}, ${q.project}, ${q.repo}, ${q.path}, ${q.reasons.join("; ")}, ${q.head}, ${await sizeKb(q.path)}, ${now})
      RETURNING *
    `;
    card.push(row!);
  }
  const ids = card.map((r) => r.id);
  const sent = await post(renderCleanupCard(card), cleanupKeyboard(card)).catch(() => null);
  if (!sent) {
    // An unseen question would keep the folder from ever being asked about.
    await sql`DELETE FROM cleanup_requests WHERE id = ANY(${ids})`;
    throw new Error("Telegram did not accept the cleanup card");
  }
  await sql`UPDATE cleanup_requests SET chat_id = ${sent.chatId}, message_id = ${sent.messageId} WHERE id = ANY(${ids})`;
  return card.length;
}

/**
 * Record a tap. An approval and its command are one transaction, and only an
 * open request can be answered, so a tap delivered twice deletes once.
 */
export async function decideCleanup(
  sql: postgres.Sql,
  id: number,
  approve: boolean,
): Promise<{ decided: boolean; card: CleanupRequest[] }> {
  const decided = await sql.begin(async (tx) => {
    const rows = await tx`
      UPDATE cleanup_requests SET status = ${approve ? "approved" : "kept"}, decided_at = now()
      WHERE id = ${id} AND status = 'open' RETURNING id
    `;
    if (rows.length === 0) return false;
    if (approve) {
      await tx`INSERT INTO admin_commands (command, payload) VALUES ('cleanup_remove', ${tx.json({ requestId: id })})`;
    }
    return true;
  });
  const [row] = await sql<CleanupRequest[]>`SELECT * FROM cleanup_requests WHERE id = ${id}`;
  return { decided, card: row ? await cardOf(sql, row) : [] };
}

/** Delete an approved folder, unless it is no longer what was approved. */
export async function removeApproved(
  deps: Omit<CleanupDeps, "post">,
  id: number,
): Promise<{ ok: boolean; output: string }> {
  const { sql, ownDir, now } = deps;
  const [request] = await sql<CleanupRequest[]>`SELECT * FROM cleanup_requests WHERE id = ${id} AND status = 'approved'`;
  if (!request) return { ok: false, output: `cleanup request ${id} is not approved` };

  if (!existsSync(request.path)) {
    await settle(deps, id, "gone");
    return { ok: true, output: `${request.path} was already gone` };
  }
  try {
    let current: Candidate | null = null;
    for await (const item of scanProject({
      project: request.project,
      path: request.repo,
      inUse: await pathsInUse(sql, ownDir),
      now: now.getTime(),
      only: request.path,
      onProblem: (path, message) => console.error(`[cleanup] ${path}: ${message}`),
    })) current = item;

    if (!current || current.kind !== request.kind || current.head !== request.head || await changedSince(request.path, request.seen_at)) {
      await settle(deps, id, "changed");
      return { ok: false, output: `${request.path} is in use or changed since the question, not deleted` };
    }
    await removeCandidate(current, true);
  } catch (err: any) {
    await settle(deps, id, "failed");
    return { ok: false, output: `${request.path}: ${err?.message ?? err}` };
  }
  await settle(deps, id, "removed");
  return { ok: true, output: `deleted ${request.path}` };
}
