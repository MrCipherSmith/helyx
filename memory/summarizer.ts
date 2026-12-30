import { sql } from "./db.ts";
import { remember, rememberSmart } from "./long-term.ts";
import { getCachedMessages } from "./short-term.ts";
import { summarizeConversation, generateBackground } from "../claude/client.ts";
import { CONFIG } from "../config.ts";
import { logger } from "../logger.ts";
import { isContentTrivial, isSummaryWorthSaving, timerKey } from "../utils/memory-triage.ts";

/**
 * Extract durable project knowledge from session messages and work summary.
 * Saves facts that are true about the project in general, not session-specific events.
 */
export async function extractProjectKnowledge(
  sessionId: number,
  projectPath: string | null,
  workSummary: string,
  messages: { role: string; content: string }[],
): Promise<void> {
  if (!projectPath || messages.length < 4) return;

  const msgSample = messages
    .slice(-30)
    .map((m) => `${m.role}: ${m.content.slice(0, 300)}`)
    .join("\n");

  const prompt = `Given this Claude Code session, extract durable project knowledge facts.

Rules:
- Facts must be TRUE about the project in general, not this specific session
- Each fact under 150 characters, one per line, no bullets
- 0-6 facts maximum; return empty if nothing durable to extract
- Skip anything already in the work summary as session-specific

Good facts:
- "Auth uses Bearer token from DASHBOARD_AUTH_TOKEN env var (dashboard/auth.ts)"
- "Port 3847 serves both MCP and dashboard via the same HTTP server"
- "migrations must be append-only — never modify existing SQL"

Bad facts (session-specific — skip these):
- "Fixed voice download bug today"
- "Added react tool to channel.ts in this session"

## Work summary (what happened this session)
${workSummary.slice(0, 1000)}

## Session messages (sample)
${msgSample}`;

  try {
    const response = await generateBackground(
      prompt,
      "You extract durable project knowledge. Output only fact lines, one per line. Empty output is valid.",
      "project-facts",
    );

    const lines = response.split("\n").filter((l) => l.trim().length > 10 && l.trim().length <= 200);
    if (lines.length === 0) return;

    for (const line of lines.slice(0, 6)) {
      await rememberSmart({
        source: "api",
        sessionId: null,
        chatId: "",
        type: "fact",
        content: line.trim(),
        tags: ["project", "learned"],
        projectPath,
      }).catch((err) => logger.error({ err }, "extractProjectKnowledge fact save failed"));
    }

    logger.info({ count: lines.length, projectPath }, "extracted project knowledge facts");
  } catch (err) {
    logger.error({ err }, "extractProjectKnowledge failed");
  }
}

// Idle timers: "sessionId:chatId" -> timeout handle
const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Reset the idle timer for a session/chat.
 * Called after each new message.
 */
export function touchIdleTimer(sessionId: number, chatId: string, projectPath?: string | null): void {
  const key = timerKey(sessionId, chatId);

  // Clear existing timer
  const existing = idleTimers.get(key);
  if (existing) clearTimeout(existing);

  // Set new timer
  const timer = setTimeout(async () => {
    idleTimers.delete(key);
    try {
      await trySummarize(sessionId, chatId, "idle", projectPath);
    } catch (err) {
      logger.error({ err, sessionId, chatId }, "idle timer error");
    }
  }, CONFIG.IDLE_TIMEOUT_MS);

  idleTimers.set(key, timer);
}

/**
 * Check if message count exceeds threshold and summarize if needed.
 */
export async function checkOverflow(
  sessionId: number,
  chatId: string,
  projectPath?: string | null,
): Promise<void> {
  const messages = getCachedMessages(sessionId, chatId);
  if (!messages || messages.length < CONFIG.SHORT_TERM_WINDOW * 2) return;
  await trySummarize(sessionId, chatId, "overflow", projectPath);
}

/**
 * Force summarize current conversation.
 *
 * Keeps the ceiling the local model had before it was raised for the background
 * summaries: `/summarize` is awaited under a "Summarizing…" message, so nobody
 * here should wait a minute and a half for a model that then falls through to
 * the cloud anyway. Raised in review — the raise was justified as "nobody is
 * watching", and on this path somebody is.
 */
export const MANUAL_SUMMARIZE_TIMEOUT_MS = 30_000;

export async function forceSummarize(
  sessionId: number,
  chatId: string,
  projectPath?: string | null,
): Promise<string | null> {
  return trySummarize(sessionId, chatId, "manual", projectPath, MANUAL_SUMMARIZE_TIMEOUT_MS);
}

/**
 * Summarize because Claude Code is about to fold its own context.
 *
 * Addressed by project path rather than session id: the caller is a hook, and a
 * hook knows the working directory it fired in and nothing about Helyx's
 * session table. Resolving it here keeps that lookup in one place instead of
 * in a shell script.
 *
 * Every chat bound to the session gets a summary, for the same reason
 * `summarizeOnDisconnect` does: a session can be open in more than one, and the
 * one that is about to lose its context is not necessarily the one that was
 * asked last.
 *
 * The local model gets a short leash here, unlike the background summaries. This
 * runs inside a 15s race in `mcp/server.ts`, and no local run can win it — a
 * cold load alone is 17s. So the attempt is bounded and the cloud model answers
 * inside the budget, rather than an abandoned 90s request per chat per
 * compaction accumulating with nothing counting them. Raised in review.
 */
export const FOLD_SUMMARIZE_TIMEOUT_MS = 4_000;
/** Leaves room in the same 15s race for the secrets scan on either side of the request. */
export const FOLD_SUMMARIZE_API_TIMEOUT_MS = 6_000;

export async function summarizeBeforeCompact(projectPath: string): Promise<number> {
  const rows = await sql`
    SELECT s.id AS session_id, cs.chat_id
    FROM sessions s
    JOIN chat_sessions cs ON cs.active_session_id = s.id
    WHERE s.project_path = ${projectPath} AND s.status = 'active' AND s.id != 0
  `.catch(() => [] as any[]);

  let summarized = 0;
  for (const row of rows as any[]) {
    const written = await trySummarize(
      Number(row.session_id),
      String(row.chat_id),
      "manual",
      projectPath,
      FOLD_SUMMARIZE_TIMEOUT_MS,
      FOLD_SUMMARIZE_API_TIMEOUT_MS,
    ).catch(() => null);
    if (written) summarized++;
  }
  return summarized;
}

/**
 * Summarize on session disconnect — saves context before session dies.
 */
export async function summarizeOnDisconnect(
  sessionId: number,
  projectPath?: string | null,
): Promise<void> {
  // Find all chats that have messages for this session
  const chats = await sql`
    SELECT DISTINCT chat_id FROM messages
    WHERE session_id = ${sessionId}
    ORDER BY chat_id
  `;
  for (const row of chats) {
    await trySummarize(sessionId, row.chat_id, "disconnect", projectPath);
  }
}

async function trySummarize(
  sessionId: number,
  chatId: string,
  trigger: "idle" | "overflow" | "manual" | "disconnect",
  projectPath?: string | null,
  timeoutMs?: number,
  apiTimeoutMs?: number,
): Promise<string | null> {
  // Get messages to summarize
  const rows = await sql`
    SELECT role, content FROM messages
    WHERE session_id = ${sessionId} AND chat_id = ${chatId}
    ORDER BY created_at DESC
    LIMIT ${CONFIG.SHORT_TERM_WINDOW * 2}
  `;

  if (rows.length < 4) return null; // Too few messages to summarize

  const messages = rows.reverse().map((r) => ({
    role: r.role as string,
    content: r.content as string,
  }));

  // Pre-check: skip trivial/chit-chat sessions (avoid polluting long-term memory)
  // Allow "manual" trigger to bypass — user explicitly requested it
  if (trigger !== "manual" && isContentTrivial(messages)) {
    logger.info({ sessionId, chatId, trigger }, "summarize skipped: trivial content");
    return null;
  }

  // Resolve project_path if not provided
  if (!projectPath) {
    const sess = await sql`SELECT project_path FROM sessions WHERE id = ${sessionId}`;
    if (sess.length > 0) projectPath = sess[0].project_path;
  }

  try {
    logger.info({ sessionId, chatId, messageCount: messages.length, trigger, projectPath: projectPath ?? null }, "summarizing");

    const { summary, facts: rawFacts } = await summarizeConversation(messages, { timeoutMs, apiTimeoutMs });
    // Defense in depth: summarizeConversation normalizes facts, but a future
    // caller or regression could still hand us undefined — guard so neither
    // `.filter` nor `.length` below throws.
    const facts = Array.isArray(rawFacts) ? rawFacts : [];

    // Post-check: validate the generated summary before saving
    if (!isSummaryWorthSaving(summary)) {
      logger.info({ sessionId, chatId, trigger }, "summarize skipped: low-quality summary output");
      return null;
    }

    // Save summary to long-term memory (scoped by project, not session)
    await remember({
      source: "telegram",
      sessionId,
      projectPath,
      chatId,
      type: "summary",
      content: summary,
      tags: [trigger],
    });

    // Save extracted facts (filter out trivial/too-short ones)
    const validFacts = facts.filter((f) => f.trim().length >= 30 && f.trim().length <= 300);
    for (const fact of validFacts) {
      await remember({
        source: "telegram",
        sessionId,
        projectPath,
        chatId,
        type: "fact",
        content: fact,
      });
    }

    logger.info({ sessionId, chatId, factCount: validFacts.length, filteredFacts: facts.length - validFacts.length }, "saved summary and facts");

    // Archive old messages, keep last SHORT_TERM_WINDOW for continuity
    await sql`
      UPDATE messages SET archived_at = now()
      WHERE session_id = ${sessionId}
        AND chat_id = ${chatId}
        AND archived_at IS NULL
        AND id NOT IN (
          SELECT id FROM messages
          WHERE session_id = ${sessionId} AND chat_id = ${chatId}
          ORDER BY created_at DESC
          LIMIT ${CONFIG.SHORT_TERM_WINDOW}
        )
    `;

    return summary;
  } catch (err) {
    logger.error({ err, sessionId, chatId }, "summarize failed");
    return null;
  }
}

/**
 * Clean up idle timers for sessions that no longer exist.
 */
export async function cleanupStaleTimers(): Promise<void> {
  if (idleTimers.size === 0) return;
  const activeIds = new Set(
    (await sql`SELECT id FROM sessions WHERE status = 'active'`).map((r) => r.id),
  );
  for (const [key, timer] of idleTimers) {
    const sessionId = Number(key.split(":")[0]);
    if (!activeIds.has(sessionId)) {
      clearTimeout(timer);
      idleTimers.delete(key);
    }
  }
}

/**
 * Stop all idle timers (for graceful shutdown).
 */
export function stopAllTimers(): void {
  for (const timer of idleTimers.values()) {
    clearTimeout(timer);
  }
  idleTimers.clear();
}

// --- Work session summarization ---

export function buildWorkSessionPrompt(
  messages: { role: string; content: string }[],
  toolCalls: { tool: string; description: string; response: string | null }[],
): string {
  const msgText = messages
    .map((m) => `${m.role}: ${m.content.slice(0, 500)}`)
    .join("\n");
  const toolText = toolCalls
    .map((t) => `[${t.tool}] ${t.description}${t.response ? " → " + String(t.response).slice(0, 200) : ""}`)
    .join("\n");

  return `You extract structured knowledge from a Claude Code work session for long-term AI-readable memory.
Output ONLY the sections below that have content. Use exact section headers. No preamble.
Max 2000 tokens. Omit obvious, routine, or trivial information.

[DECISIONS]
<decision_label>: <rationale>

[FILES]
<relative/path>: <change_description> | <reason>

[PROBLEMS]
<problem_description>: <solution_applied>

[PENDING]
<task_or_known_issue>

[CONTEXT]
<non_obvious_constraint_or_fact_future_sessions_must_know>

## Dialogue (user↔assistant)
${msgText}

## Tool Calls
${toolText}`;
}

async function generateWorkSummary(prompt: string): Promise<string> {
  const response = await generateBackground(
    prompt,
    "You extract structured knowledge from work sessions. Output only the requested sections.",
    "work-summary",
  );
  return response.trim();
}

/**
 * Summarize a completed work session: fetches messages + tool calls, generates
 * a structured summary, embeds it, saves to memories, archives messages, and
 * marks the session terminated.
 */
export async function summarizeWork(sessionId: number): Promise<boolean> {
  // 1. Fetch all messages and permission_requests for this session
  const messages = await sql`
    SELECT role, content, created_at FROM messages
    WHERE session_id = ${sessionId}
    ORDER BY created_at ASC
  `;
  const toolCalls = await sql`
    SELECT tool_name, description, response, created_at FROM permission_requests
    WHERE session_id = ${sessionId}
    ORDER BY created_at ASC
  `;

  if (messages.length < 4) {
    logger.info({ sessionId, messageCount: messages.length }, "summarizeWork skipped: too few messages");
    return false;
  }

  // 2. Resolve project_path
  const [sess] = await sql`SELECT project_path FROM sessions WHERE id = ${sessionId}`;
  const projectPath = sess?.project_path ?? null;

  // 3. Build work-session prompt
  const prompt = buildWorkSessionPrompt(
    messages.map((r) => ({ role: r.role as string, content: r.content as string })),
    toolCalls.map((r) => ({
      tool: r.tool_name as string,
      description: r.description as string,
      response: r.response as string | null,
    })),
  );

  // 4. Call Claude API with 30s timeout
  let summary: string;
  try {
    const result = await Promise.race([
      generateWorkSummary(prompt),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 30_000),
      ),
    ]) as string;
    // An answer with nothing in it is not an answer. The fallback below existed
    // only for a throw or a timeout, so a model that replied with an empty
    // string produced an empty project_context — a session's whole record
    // saved as "". Found by covering this path.
    if (!result.trim()) throw new Error("empty summary");
    summary = result;
  } catch (err) {
    // Fallback: concatenate raw messages
    logger.warn({ sessionId }, "summarizeWork: api error/timeout, using fallback summary");
    summary = messages
      .map((r) => `${r.role}: ${String(r.content).slice(0, 200)}`)
      .join("\n");
  }

  // 5. Save to memories with smart reconciliation (outside transaction — acceptable)
  let memId: number | undefined;
  try {
    const mem = await rememberSmart({
      source: "api",
      sessionId: null,
      chatId: "",
      type: "project_context",
      content: summary,
      tags: ["exit"],
      projectPath,
    });
    memId = mem.id;
    logger.info({ sessionId, action: mem.action, memoryId: mem.id }, "project_context saved");
  } catch (memErr) {
    logger.error({ err: memErr, sessionId }, "failed to save memory");
  }

  // 5b. Extract durable project knowledge (non-blocking, best-effort)
  extractProjectKnowledge(
    sessionId,
    projectPath,
    summary,
    messages.map((r) => ({ role: r.role as string, content: r.content as string })),
  ).catch((err) => logger.error({ err, sessionId }, "extractProjectKnowledge error"));

  // 6-8. Archive messages/tool calls and mark session terminated atomically
  try {
    await sql.begin(async (tx) => {
      // 6. Mark messages and permission_requests archived
      await tx`
        UPDATE messages SET archived_at = now()
        WHERE session_id = ${sessionId} AND archived_at IS NULL
      `;
      await tx`
        UPDATE permission_requests SET archived_at = now()
        WHERE session_id = ${sessionId} AND archived_at IS NULL
      `;

      // 7. Set session status = 'terminated'
      await tx`UPDATE sessions SET status = 'terminated', last_active = now() WHERE id = ${sessionId}`;

      logger.info({ sessionId, memoryId: memId }, "messages archived, session terminated");
    });
  } catch (txErr) {
    // Transaction failed — at minimum, mark session terminated
    logger.error({ err: txErr, sessionId }, "transaction failed, forcing termination");
    await sql`UPDATE sessions SET status = 'terminated', last_active = now() WHERE id = ${sessionId}`.catch(() => {});
    await sql`UPDATE messages SET archived_at = now() WHERE session_id = ${sessionId} AND archived_at IS NULL`.catch(() => {});
    await sql`UPDATE permission_requests SET archived_at = now() WHERE session_id = ${sessionId} AND archived_at IS NULL`.catch(() => {});
  }

  return true;
}

/**
 * Extract project facts from a Claude Code transcript file (.jsonl).
 * Called by the Stop hook at session end.
 * Parses the transcript, extracts assistant/user turns, and saves durable facts.
 */
export async function extractFactsFromTranscript(
  transcriptPath: string,
  projectPath: string,
): Promise<number> {
  const { readFileSync } = await import("fs");
  const { localTranscriptPath, resolveTranscript } = await import("../utils/transcript-locate.ts");

  // The hook posts a host path and this process may be in a container. Failing
  // to translate it is what made this function log a warning per session and
  // save nothing, for weeks. The scan is the second answer, not the first: it
  // opens up to forty files, and this path runs once per session end, which is
  // the only place that can afford it.
  const readable =
    localTranscriptPath(transcriptPath) ?? (await resolveTranscript(projectPath));

  if (!readable) {
    logger.warn({ transcriptPath, projectPath }, "extractFactsFromTranscript: file not found");
    return 0;
  }

  // Parse JSONL transcript — extract user/assistant turns
  const lines = readFileSync(readable, "utf-8").split("\n").filter(Boolean);
  const turns: { role: string; content: string }[] = [];
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const type = entry.type;
      if (type !== "user" && type !== "assistant") continue;

      const msg = entry.message ?? {};
      const content = msg.content;
      let text = "";
      if (typeof content === "string") {
        text = content;
      } else if (Array.isArray(content)) {
        text = content
          .filter((c: any) => c?.type === "text")
          .map((c: any) => c.text ?? "")
          .join("\n");
      }
      if (text.trim().length > 10) {
        turns.push({ role: type, content: text.trim() });
      }
    } catch {
      // skip malformed lines
    }
  }

  if (turns.length < 4) {
    logger.info({ transcriptPath, turns: turns.length }, "extractFactsFromTranscript: too few turns");
    return 0;
  }

  // Call extractProjectKnowledge with the transcript turns
  const workSummary = turns
    .slice(-10)
    .map((t) => `${t.role}: ${t.content.slice(0, 200)}`)
    .join("\n");

  await extractProjectKnowledge(0, projectPath, workSummary, turns.slice(-40));
  logger.info({ transcriptPath, projectPath, turns: turns.length }, "extractFactsFromTranscript: done");
  return turns.length;
}
