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
  OUTSIDE,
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

/**
 * A day brings two cards at most, the largest folders first; the rest wait. The
 * clean ones are answered together, so more of them fit.
 */
const MAX_DOUBTFUL = 10;
const MAX_CLEAN = 15;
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

/** Nothing in these is at risk; only the place made them a question. */
const isClean = (item: { reasons: string | string[] }) => String(item.reasons) === OUTSIDE;

export function renderCleanupCard(card: CleanupRequest[]): string {
  const clean = card.every(isClean);
  const lines = card.map((r, i) => {
    const note = r.status !== "open" ? STATUS_LINE[r.status] : clean ? "" : escapeHtml(cut(r.reasons, 220));
    return `${i + 1}. ${itemLabel(r, Number(r.size_kb))}${note ? `\n   ${note}` : ""}`;
  });
  const open = card.some((r) => r.status === "open");
  const title = !open
    ? "🧹 <b>Уборка: ответы получены</b>"
    : clean
      ? "🧹 <b>Удалить эти worktree?</b> В них всё сохранено в git, но лежат они не в папках для агентов."
      : "🧹 <b>Удалить эти папки?</b> Сам не стал, есть сомнения.";
  return [title, "", ...lines, ...(open && !clean ? ["", "Удаление нельзя отменить."] : [])].join("\n");
}

export function cleanupKeyboard(card: CleanupRequest[]): Keyboard {
  const open = card.map((r, i) => ({ r, n: i + 1 })).filter(({ r }) => r.status === "open");
  const keep = ({ r, n }: (typeof open)[number], label = "📌") =>
    ({ text: `${label} ${n}`, callback_data: cleanupCallbackData("cleanup_keep", r.id) });

  if (open.length === 0) return [];
  if (card.every(isClean)) {
    // First the ones to keep, then the rest in one tap.
    const rows: Keyboard = [[{ text: `🗑 Удалить все (${open.length})`, callback_data: cleanupCallbackData("cleanup_all", open[0]!.r.id) }]];
    for (let i = 0; i < open.length; i += 5) rows.push(open.slice(i, i + 5).map((item) => keep(item)));
    return rows;
  }
  return open.map((item) => [
    { text: `🗑 Удалить ${item.n}`, callback_data: cleanupCallbackData("cleanup_rm", item.r.id) },
    keep(item, "📌 Оставить"),
  ]);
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

async function setStatus(sql: postgres.Sql, id: number, status: RequestStatus): Promise<void> {
  await sql`UPDATE cleanup_requests SET status = ${status}, decided_at = now() WHERE id = ${id}`;
}

async function redraw({ sql, edit }: Pick<CleanupDeps, "sql" | "edit">, request: CleanupRequest): Promise<void> {
  if (!request.chat_id || !request.message_id) return;
  const card = await cardOf(sql, request);
  await edit(request.chat_id, Number(request.message_id), renderCleanupCard(card), cleanupKeyboard(card)).catch(() => {});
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
  const quiet = await sql<CleanupRequest[]>`
    SELECT * FROM cleanup_requests
    WHERE status IN ('open', 'approved')
       OR (status = 'kept' AND decided_at > now() - make_interval(days => ${KEEP_DAYS}))
  `;
  for (const row of quiet) {
    if (row.status === "open" && !existsSync(row.path)) {
      await setStatus(sql, row.id, "gone");
      await redraw(deps, row);
    }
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
        if (answered) {
          await setStatus(sql, answered.id, "removed");
          await redraw(deps, answered);
        }
      }
    } catch (err: any) {
      onProblem(project.path, err?.message ?? String(err));
    }
  }

  if (removed.length > 0) await post(renderRemoved(removed)).catch((err) => onProblem("report", String(err)));

  const sized: Removed[] = [];
  for (const item of questions) sized.push({ item, kb: await sizeKb(item.path) });
  sized.sort((a, b) => b.kb - a.kb);
  const asked =
    await ask(deps, sized.filter((q) => isClean(q.item)).slice(0, MAX_CLEAN)) +
    await ask(deps, sized.filter((q) => !isClean(q.item)).slice(0, MAX_DOUBTFUL));
  return { removed, asked };
}

async function ask({ sql, now, post }: CleanupDeps, questions: Removed[]): Promise<number> {
  if (questions.length === 0) return 0;
  const card: CleanupRequest[] = [];
  for (const { item: q, kb } of questions) {
    const [row] = await sql<CleanupRequest[]>`
      INSERT INTO cleanup_requests (kind, project, repo, path, reasons, head, size_kb, seen_at)
      VALUES (${q.kind}, ${q.project}, ${q.repo}, ${q.path}, ${q.reasons.join("; ")}, ${q.head}, ${kb}, ${now})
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
 * Record a tap. An approval and its command are one transaction, and only open
 * requests can be answered, so a tap delivered twice deletes once.
 */
export async function decideCleanup(
  sql: postgres.Sql,
  id: number,
  action: "cleanup_rm" | "cleanup_keep" | "cleanup_all",
): Promise<{ decided: boolean; card: CleanupRequest[] }> {
  const [row] = await sql<CleanupRequest[]>`SELECT * FROM cleanup_requests WHERE id = ${id}`;
  if (!row) return { decided: false, card: [] };
  // "All" is offered only for clean folders and must not reach any other.
  const ids = action === "cleanup_all" ? (await cardOf(sql, row)).filter(isClean).map((r) => r.id) : [id];

  const decided = await sql.begin(async (tx) => {
    const rows = await tx<{ id: number }[]>`
      UPDATE cleanup_requests SET status = ${action === "cleanup_keep" ? "kept" : "approved"}, decided_at = now()
      WHERE id = ANY(${ids}) AND status = 'open' RETURNING id
    `;
    if (rows.length > 0 && action !== "cleanup_keep") {
      const requestIds = rows.map((r) => r.id);
      await tx`INSERT INTO admin_commands (command, payload) VALUES ('cleanup_remove', ${tx.json({ requestIds })})`;
    }
    return rows.length > 0;
  });
  return { decided, card: await cardOf(sql, row) };
}

/** Delete approved folders, except those that are no longer what was approved. */
export async function removeApproved(
  deps: Omit<CleanupDeps, "post">,
  ids: number[],
): Promise<{ ok: boolean; output: string }> {
  const { sql } = deps;
  const requests = await sql<CleanupRequest[]>`
    SELECT * FROM cleanup_requests WHERE id = ANY(${ids}) AND status = 'approved' ORDER BY id
  `;
  if (requests.length === 0) return { ok: false, output: `no approved cleanup request in ${ids.join(", ")}` };

  const output: string[] = [];
  let ok = true;
  for (const request of requests) {
    const outcome = await removeOne(deps, request)
      .catch((err): { status: RequestStatus; note: string } => ({ status: "failed", note: err?.message ?? String(err) }));
    await setStatus(sql, request.id, outcome.status);
    output.push(`${request.path}: ${outcome.note}`);
    if (outcome.status === "failed" || outcome.status === "changed") ok = false;
  }
  // Once, at the end: Telegram limits how often a message may be edited.
  await redraw(deps, requests[0]!);
  return { ok, output: output.join("\n") };
}

async function removeOne(
  { sql, ownDir, now }: Omit<CleanupDeps, "post">,
  request: CleanupRequest,
): Promise<{ status: RequestStatus; note: string }> {
  if (!existsSync(request.path)) return { status: "gone", note: "was already gone" };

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
    return { status: "changed", note: "in use or changed since the question, not deleted" };
  }
  await removeCandidate(current, true);
  return { status: "removed", note: "deleted" };
}
