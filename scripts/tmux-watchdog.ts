/**
 * tmux-watchdog — monitors active Claude Code sessions via tmux.
 *
 * Queries the DB every 5 s for sessions with status = 'active', finds their
 * corresponding tmux windows, and checks for seven categories of problems:
 *
 *   1. Permission prompts  — external MCP tool permission dialogs in the terminal.
 *      Sends Telegram message with Yes/Always/No buttons; feeds response back
 *      via tmux send-keys. Reuses the perm: callback flow.
 *
 *   2. Stall              — session shows Claude spinner but last_active is stale
 *      (channel process hung, e.g. MCP transport deadlock).
 *      Alert threshold: spinner visible + last_active > STALL_THRESHOLD_MS.
 *
 *   3. Editor open        — vim/nano opened (usually by git commit without -m).
 *      Blocks the session until the editor is closed.
 *
 *   4. Credential prompt  — git/ssh asking for password or passphrase.
 *      Blocks the session indefinitely.
 *
 *   5. Crash / restart    — Claude Code exited with a non-zero code and
 *      run-cli.sh is restarting it.
 *
 *   6. Idle                — no message queued for this session in over
 *      IDLE_THRESHOLD_MS and no turn in progress. Alerts with a Stop button;
 *      never stops anything on its own — see the check's own comment for why.
 *
 *   7. Resume-from-summary — Claude Code's own gate on `--continue` for a
 *      large/old session ("Resuming the full session will consume...").
 *      Auto-accepts the recommended default (resume from summary) and
 *      notifies the operator it happened.
 *
 * Only windows that have a live 'active' session in the DB are inspected;
 * idle or terminated sessions are skipped entirely.
 */

import { alwaysPattern } from "../utils/auto-approve.ts";
import type postgres from "postgres";
import { stripAnsi } from "../utils/terminal.ts";
import { isPermissionPrompt, findPromptSignal, PERM_SIGNAL_RE, PERM_CHOICE_RE } from "../utils/permission-prompt.ts";
import { escapeHtml } from "../utils/html.ts";
import { permissionKeyboard, PROMPT_HEADER } from "../utils/permission-render.ts";
import { meaningfulPaneLines } from "../utils/pane-parse.ts";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS   = 5_000;
const TMUX_SESSION       = "bots";
const TELEGRAM_API       = "https://api.telegram.org";

// last_active is renewed every 20 s by the channel lease; alert if 2.5× stale
const STALL_THRESHOLD_MS = 50_000; // 50 s

// Genuinely idle, not stuck: no new message queued for this session in this
// long, checked against message_queue rather than last_active — last_active
// is the lease heartbeat (channel/session.ts's renewLease), renewed every
// ~20s purely by the process being alive, so it never goes stale on its own
// and cannot tell "idle" from "busy". A stuck/wedged session is STALL_*'s
// job, not this one's.
const IDLE_THRESHOLD_MS = 2 * 60 * 60_000; // 2 hours

// Alert cooldowns — avoid spam for persistent conditions
const STALL_COOLDOWN_MS      = 10 * 60_000; // re-alert every 10 min
const EDITOR_COOLDOWN_MS     =  5 * 60_000;
const CREDENTIAL_COOLDOWN_MS =  5 * 60_000;
const CRASH_COOLDOWN_MS      =  3 * 60_000;
const RESUME_COOLDOWN_MS     =  3 * 60_000;
const IDLE_COOLDOWN_MS       = 60 * 60_000; // re-alert hourly, not every 5s poll
const IDLE_MAX_REMINDERS     = 3; // stop nagging after this many ignored reminders

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ActiveSession {
  sessionId:    number;
  projectId:    number | null;  // for the Stop button's callback_data — null if this session has no `projects` row
  project:      string;       // tmux window name
  projectPath:  string | null; // absolute path — used for pane matching in split-pane mode
  lastActive:   Date;
  lastMessageAt:Date | null;  // most recent message_queue row for this session — the idle-detection signal, not lastActive
  chatId:       string | null;
  forumChatId:  string | null;
  forumTopicId: number | null;
}

interface PendingPermEntry {
  requestId:    string;
  chatId:       string;
  telegramMsgId:number | null;
  startedAt:    number;
  resolvedAt?:  number;
}

type AlertKind = "stall" | "editor" | "credential" | "crash" | "idle" | "resume";

interface WindowState {
  sessionId:          number;
  pendingPermission?: PendingPermEntry;
  alerts:             Partial<Record<AlertKind, number>>;  // kind → last sent ms
  // Idle reminders update one message instead of posting a new one each
  // cooldown tick; capped at IDLE_MAX_REMINDERS so an ignored session stops
  // nagging instead of accumulating a new "Stop it?" message every hour.
  idleAlertMessageId?: number;
  idleAlertCount?:     number;
}

// ---------------------------------------------------------------------------
// Tmux helpers
// ---------------------------------------------------------------------------

async function runShell(cmd: string): Promise<string> {
  try {
    const proc = Bun.spawn(["bash", "-c", cmd], { stdout: "pipe", stderr: "pipe" });
    const out  = await new Response(proc.stdout).text();
    await proc.exited;
    return out.trim();
  } catch {
    return "";
  }
}

async function capturePane(windowName: string, numLines = 60): Promise<string[]> {
  const raw = await runShell(
    `tmux capture-pane -t "${TMUX_SESSION}:${windowName}" -p -S -${numLines} 2>/dev/null || true`,
  );
  return raw.split("\n").map((line) => stripAnsi(line));
}

/**
 * Capture only the current visible screen — no scroll-back.
 * Used for interactive UI detection (permission prompts, editors, credentials).
 * If a dialog has scrolled into history it has already been answered, so detecting
 * it again from scroll-back would be a false positive.
 */
async function capturePaneVisible(windowName: string): Promise<string[]> {
  const raw = await runShell(
    `tmux capture-pane -t "${TMUX_SESSION}:${windowName}" -p 2>/dev/null || true`,
  );
  return raw.split("\n").map((line) => stripAnsi(line));
}

/** List windows in the bots session: [{name, index}] */
async function listBotWindows(): Promise<Array<{ name: string; index: string }>> {
  const out = await runShell(
    `tmux list-windows -t ${TMUX_SESSION} -F "#{window_index} #{window_name}" 2>/dev/null || true`,
  );
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const sp = l.indexOf(" ");
      return { index: l.slice(0, sp), name: l.slice(sp + 1).trim() };
    });
}

/**
 * List all panes across all windows in the bots session.
 * Returns [{target, currentPath}] where target is "windowIndex.paneIndex"
 * e.g. "0.1" for window 0, pane 1.
 * Used for split-pane mode where projects are panes, not windows.
 */
async function listBotPanes(): Promise<Array<{ target: string; currentPath: string }>> {
  const out = await runShell(
    `tmux list-panes -t ${TMUX_SESSION} -a -F "#{window_index}.#{pane_index} #{pane_current_path}" 2>/dev/null || true`,
  );
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const sp = l.indexOf(" ");
      return { target: l.slice(0, sp), currentPath: l.slice(sp + 1).trim() };
    });
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

const SPINNER_RE      = /^[·✶✻]\s+.+/;
const VIM_RE          = /--\s*(INSERT|NORMAL|VISUAL|REPLACE)\s*--/;
const NANO_RE         = /\^G\s*(Get Help|Help)|\^X\s*(Exit|Close)/i;
const CREDENTIAL_RE   = /(password|passphrase|username for\s+['"]https?:|token).*:\s*$/i;
const CRASH_RE        = /\[run-cli\] Exited with code ([1-9]\d*)/;
// "development channels" startup warning — shown once per new Claude Code process.
// run-cli.sh already tries to auto-confirm, but this is a watchdog fallback for
// cases where the shell-side watcher times out or races with a window recreation.
const DEV_CHANNEL_SIGNAL_RE = /dangerously-load-development-channels/i;
const DEV_CHANNEL_CONFIRM_RE = /Enter to confirm/i;
// "Resuming the full session will consume..." — Claude Code's own gate, shown on
// `--continue` once a session has grown large/old enough that resuming it in full
// would burn a lot of usage. Shares DEV_CHANNEL_CONFIRM_RE's "Enter to confirm"
// line; option 1 ("Resume from summary") is both the default and the recommended
// choice, so accepting it is safe to automate rather than leave the session
// frozen until someone happens to notice and press Enter by hand.
const RESUME_PROMPT_SIGNAL_RE = /Resuming the full session will consume/i;

/**
 * Detect the "development channels" startup warning that Claude Code shows when
 * launched with --dangerously-load-development-channels. Returns true if the
 * dialog is visible and waiting for Enter.
 * Only checks the visible screen (no scroll-back) — if it scrolled away, it was
 * already confirmed.
 */
/** Exported for the tests, which drive them over pane text rather than a terminal. */
export function detectDevChannelPrompt(lines: string[]): boolean {
  const hasWarning = lines.some((l) => DEV_CHANNEL_SIGNAL_RE.test(l));
  const hasConfirm = lines.some((l) => DEV_CHANNEL_CONFIRM_RE.test(l));
  return hasWarning && hasConfirm;
}

/**
 * Detect Claude Code's "resume from summary vs full session" gate. Returns true
 * if the dialog is visible and waiting for Enter (option 1, "Resume from
 * summary", is the default/recommended choice).
 * Only checks the visible screen — if it scrolled away, it was already answered.
 */
export function detectResumePrompt(lines: string[]): boolean {
  const hasSignal = lines.some((l) => RESUME_PROMPT_SIGNAL_RE.test(l));
  const hasConfirm = lines.some((l) => DEV_CHANNEL_CONFIRM_RE.test(l));
  return hasSignal && hasConfirm;
}

/** Exported for the tests, which drive them over pane text rather than a terminal. */
export function detectPermissionPrompt(
  lines: string[],
): { toolName: string; description: string } | null {
  // Shared with utils/status-format.ts, which shows 💬 for the same condition.
  if (!isPermissionPrompt(lines)) return null;
  const signalIdx = findPromptSignal(lines);

  const ctx = lines.slice(Math.max(0, signalIdx - 25), signalIdx);
  let toolName = "";
  for (let i = ctx.length - 1; i >= 0; i--) {
    const line = ctx[i].trim();
    const m1 = line.match(/\b(mcp__[\w]+__[\w]+)\b/);
    if (m1) { toolName = m1[1]; break; }
    const m2 = line.match(/\b(\w+)\s*-\s*([\w_]+)\s*\(MCP\)/i);
    if (m2) { toolName = `mcp__${m2[1]}__${m2[2]}`; break; }
    const m3 = line.match(/(\w+)\s+wants\s+to\s+use\s+([\w_]+)/i);
    if (m3) { toolName = `mcp__${m3[1]}__${m3[2]}`; break; }
  }
  if (!toolName) toolName = "mcp:unknown";

  const description = ctx
    .map((l) => l.trim())
    .filter((l) => l && !/^[╭╰│─ ]+$/.test(l) && !/^[·✶✻●⎿]/.test(l))
    .slice(-4)
    .join("\n")
    .trim() || toolName;

  return { toolName, description };
}

/** True if the pane currently shows an active Claude spinner line */
/** Exported for the tests, which drive them over pane text rather than a terminal. */
export function detectSpinner(lines: string[]): boolean {
  // Look at the last 10 lines (spinner is near the bottom)
  return lines.slice(-10).some((l) => SPINNER_RE.test(l.trim()));
}

/** Exported for the tests, which drive them over pane text rather than a terminal. */
export function detectEditor(lines: string[]): "vim" | "nano" | null {
  for (const l of lines.slice(-20)) {
    if (VIM_RE.test(l))  return "vim";
    if (NANO_RE.test(l)) return "nano";
  }
  return null;
}

/** Exported for the tests, which drive them over pane text rather than a terminal. */
export function detectCredential(lines: string[]): string | null {
  for (const l of lines.slice(-5)) {
    const m = l.trim().match(CREDENTIAL_RE);
    if (m) return m[0].trim();
  }
  return null;
}

/** Exported for the tests, which drive them over pane text rather than a terminal. */
export function detectCrash(lines: string[]): number | null {
  for (const l of lines.slice(-10)) {
    const m = l.match(CRASH_RE);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Alert cooldown
// ---------------------------------------------------------------------------

/** Exported for the tests, which drive them over pane text rather than a terminal. */
export function canAlert(state: WindowState, kind: AlertKind, cooldownMs: number): boolean {
  const last = state.alerts[kind];
  return !last || Date.now() - last > cooldownMs;
}

function markAlerted(state: WindowState, kind: AlertKind): void {
  state.alerts[kind] = Date.now();
}

// ---------------------------------------------------------------------------
// Telegram helpers
// ---------------------------------------------------------------------------

function resolveChat(
  session: ActiveSession,
): { chatId: string; forumExtra: Record<string, unknown> } | null {
  if (session.forumChatId && session.forumTopicId) {
    return { chatId: session.forumChatId, forumExtra: { message_thread_id: session.forumTopicId } };
  }
  // Forum mode is on bot-wide (forumChatId is the same non-null value for
  // every session) but THIS session's topic didn't resolve. Falling through
  // to session.chatId here used to be exactly how a watchdog alert landed in
  // General with no thread_id: that column can hold the shared group
  // chat_id itself once forum mode is active, and nothing downstream would
  // notice. Skip and log instead of guessing.
  if (session.forumChatId) {
    console.error(`[watchdog] session #${session.sessionId} (${session.project}): forum mode active but topic did not resolve — skipping alert rather than risking a send to General`);
    return null;
  }
  if (session.chatId) {
    return { chatId: session.chatId, forumExtra: {} };
  }
  return null;
}

async function telegramPost(
  token: string,
  method: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown }> {
  try {
    const res = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as { ok: boolean; result?: unknown };
    return data;
  } catch {
    return { ok: false };
  }
}

async function sendAlert(
  token: string,
  chatId: string,
  text: string,
  forumExtra: Record<string, unknown> = {},
  buttons?: Array<{ text: string; callback_data: string }>,
): Promise<void> {
  const reply_markup = buttons?.length
    ? { inline_keyboard: [buttons] }
    : undefined;
  await telegramPost(token, "sendMessage", {
    chat_id: Number(chatId),
    text,
    parse_mode: "HTML",
    ...(reply_markup ? { reply_markup } : {}),
    ...forumExtra,
  });
}

async function sendPermissionMessage(
  token: string,
  chatId: string,
  requestId: string,
  toolName: string,
  description: string,
  forumExtra: Record<string, unknown>,
): Promise<{ ok: boolean; messageId: number | null }> {
  const text =
    `${PROMPT_HEADER} (terminal)\n\n` +
    `<b>${escapeHtml(toolName)}</b>\n` +
    `<i>${escapeHtml(description.slice(0, 300))}</i>`;
  const res = await telegramPost(token, "sendMessage", {
    chat_id: Number(chatId),
    text,
    parse_mode: "HTML",
    reply_markup: permissionKeyboard(requestId),
    ...forumExtra,
  });
  const msgId = (res.result as { message_id?: number } | undefined)?.message_id ?? null;
  return { ok: res.ok, messageId: msgId };
}

async function editTelegramMessage(
  token: string,
  chatId: string,
  messageId: number,
  text: string,
  buttons?: Array<{ text: string; callback_data: string }>,
): Promise<void> {
  await telegramPost(token, "editMessageText", {
    chat_id: Number(chatId),
    message_id: messageId,
    text,
    parse_mode: "HTML",
    ...(buttons?.length ? { reply_markup: { inline_keyboard: [buttons] } } : {}),
  });
}

// ---------------------------------------------------------------------------
// Permission prompt handling
// ---------------------------------------------------------------------------

async function handlePermissionPrompt(
  sql: postgres.Sql,
  token: string,
  windowName: string,
  state: WindowState,
  session: ActiveSession,
  detected: { toolName: string; description: string },
): Promise<void> {
  const chat = resolveChat(session);
  if (!chat) {
    console.warn(`[watchdog] no chat for ${windowName} — skipping permission`);
    return;
  }

  const requestId = `tmux-${crypto.randomUUID()}`;
  const sendResult = await sendPermissionMessage(
    token, chat.chatId, requestId,
    detected.toolName, detected.description, chat.forumExtra,
  );
  if (!sendResult.ok) {
    console.warn(`[watchdog] failed to send permission msg for ${windowName}`);
    return;
  }

  await sql`
    INSERT INTO permission_requests
      (id, session_id, chat_id, tool_name, description, message_id, tmux_target)
    VALUES
      (${requestId}, ${session.sessionId}, ${chat.chatId}, ${detected.toolName},
       ${detected.description.slice(0, 1000)}, ${sendResult.messageId},
       ${"bots:" + windowName})
    ON CONFLICT (id) DO NOTHING
  `.catch((e) => console.error("[watchdog] perm insert:", e.message));
  // Read off a screen, a command may be cut or wrapped, so only whole-tool
  // rules are offered here; a shell command can be allowed once.
  const alwaysRule = alwaysPattern(detected.toolName, null);
  if (alwaysRule) {
    await sql`UPDATE permission_requests SET always_pattern = ${alwaysRule} WHERE id = ${requestId}`
      .catch((e) => console.error("[watchdog] perm rule:", e.message));
  }

  const entry: PendingPermEntry = {
    requestId,
    chatId: chat.chatId,
    telegramMsgId: sendResult.messageId,
    startedAt: Date.now(),
  };
  state.pendingPermission = entry;

  console.log(`[watchdog] permission prompt in ${windowName}, id=${requestId}`);
  pollPermissionResponse(sql, token, windowName, state, entry).catch((e) =>
    console.error("[watchdog] perm poll:", e.message),
  );
}

async function pollPermissionResponse(
  sql: postgres.Sql,
  token: string,
  windowName: string,
  state: WindowState,
  entry: PendingPermEntry,
): Promise<void> {
  const deadline = entry.startedAt + 600_000;

  // Give the terminal a moment to render before the first check.
  // Without this, a very fast auto-approval or key-press could make the dialog
  // disappear before we even get to check, causing an immediate false
  // "Resolved in terminal" on the very first iteration.
  await Bun.sleep(1_000);

  while (Date.now() < deadline) {
    // The window's session was swapped underneath this poll (see the
    // session-swap check in pollWindows) — the entry was invalidated by
    // stamping resolvedAt without going through this function's own
    // resolution paths. Bail out without sending anything into whatever
    // session now owns this window (F-008).
    if (entry.resolvedAt) {
      console.log(`[watchdog] ${entry.requestId}: invalidated by session swap — abandoning poll`);
      return;
    }

    // User responded via Telegram
    const rows = await sql`
      SELECT response FROM permission_requests
      WHERE id = ${entry.requestId} AND response IS NOT NULL
    `.catch(() => [] as any[]);

    if (rows.length > 0) {
      const behavior = rows[0].response as string;
      const key = behavior === "deny" ? "3" : behavior === "always" ? "2" : "1";
      await runShell(`tmux send-keys -t "${TMUX_SESSION}:${windowName}" "${key}" Enter`);
      console.log(`[watchdog] ${entry.requestId}: ${behavior} → key ${key}`);
      entry.resolvedAt = Date.now();
      await sql`UPDATE permission_requests SET archived_at = NOW() WHERE id = ${entry.requestId}`.catch(() => {});
      state.pendingPermission = undefined;
      return;
    }

    // Prompt disappeared — user answered in terminal.
    // Use visible-only capture: same as detection, so we don't say "gone" just
    // because the dialog scrolled into history while still being active.
    const paneLines = await capturePaneVisible(windowName);
    const stillActive = paneLines.some(
      (l) => PERM_SIGNAL_RE.test(l) || PERM_CHOICE_RE.test(l),
    );
    if (!stillActive) {
      console.log(`[watchdog] ${entry.requestId}: prompt gone (answered locally)`);
      entry.resolvedAt = Date.now();
      if (entry.telegramMsgId) {
        await editTelegramMessage(token, entry.chatId, entry.telegramMsgId, `⚡ Resolved in terminal`);
      }
      await sql`UPDATE permission_requests SET archived_at = NOW() WHERE id = ${entry.requestId}`.catch(() => {});
      state.pendingPermission = undefined;
      return;
    }

    await Bun.sleep(500);
  }

  // The window's session may have been swapped out on the very last tick
  // before the deadline check above ran again — re-check before acting.
  if (entry.resolvedAt) {
    console.log(`[watchdog] ${entry.requestId}: invalidated by session swap — abandoning poll`);
    return;
  }

  // Timeout
  console.warn(`[watchdog] ${entry.requestId}: timeout, auto-denying`);
  await runShell(`tmux send-keys -t "${TMUX_SESSION}:${windowName}" "3" Enter`);
  entry.resolvedAt = Date.now();
  if (entry.telegramMsgId) {
    await editTelegramMessage(token, entry.chatId, entry.telegramMsgId, `⏰ Timeout — denied`);
  }
  await sql`UPDATE permission_requests SET archived_at = NOW() WHERE id = ${entry.requestId}`.catch(() => {});
  state.pendingPermission = undefined;
}

// ---------------------------------------------------------------------------
// Main poll loop
// ---------------------------------------------------------------------------

/** Exported for the tests, which drive them over pane text rather than a terminal. */
export async function fetchActiveSessions(sql: postgres.Sql): Promise<ActiveSession[]> {
  const rows = await sql`
    SELECT
      s.id           AS session_id,
      s.project,
      s.project_path,
      s.last_active,
      cs.chat_id,
      p.id           AS project_id,
      p.forum_topic_id,
      bc.value       AS forum_chat_id,
      lm.last_message_at
    FROM sessions s
    LEFT JOIN chat_sessions cs  ON cs.active_session_id = s.id
    LEFT JOIN projects p        ON p.name = s.project
    LEFT JOIN bot_config bc     ON bc.key = 'forum_chat_id'
    LEFT JOIN LATERAL (
      SELECT MAX(created_at) AS last_message_at
      FROM message_queue
      WHERE session_id = s.id
    ) lm ON true
    WHERE s.status = 'active'
      AND s.project IS NOT NULL
      AND s.id != 0
  `.catch(() => [] as any[]);

  return rows.map((r: any) => ({
    sessionId:    r.session_id   as number,
    projectId:    r.project_id   as number | null,
    project:      r.project      as string,
    projectPath:  r.project_path as string | null,
    lastActive:   new Date(r.last_active),
    lastMessageAt: r.last_message_at ? new Date(r.last_message_at) : null,
    chatId:       r.chat_id      as string | null,
    forumChatId:  (r.forum_chat_id as string) || null,
    forumTopicId: r.forum_topic_id as number | null,
  }));
}

/** Session ids that currently have an open status message — a turn in progress. */
export async function fetchSessionsWithOpenStatus(sql: postgres.Sql): Promise<Set<number>> {
  const rows = await sql`
    SELECT DISTINCT session_id FROM active_status_messages WHERE session_id IS NOT NULL
  `.catch(() => [] as any[]);
  return new Set(rows.map((r: any) => r.session_id as number));
}

/** Write last N meaningful lines of the pane to sessions.pane_snapshot. */
export async function writePaneSnapshot(sql: postgres.Sql, sessionId: number, lines: string[]): Promise<void> {
  const meaningful = meaningfulPaneLines(lines);
  if (meaningful.length === 0) return;
  const snapshot = meaningful.join("\n");
  await sql`
    UPDATE sessions SET pane_snapshot = ${snapshot}, pane_snapshot_at = NOW()
    WHERE id = ${sessionId}
  `.catch(() => {});
}

async function pollWindows(
  sql: postgres.Sql,
  token: string,
  states: Map<string, WindowState>,
): Promise<void> {
  // Check ALL bot windows for the dev-channel startup prompt before anything else.
  // This must happen independently of session status: the session only becomes
  // 'active' AFTER the prompt is confirmed, so checking only active sessions
  // creates an unresolvable deadlock for newly-started windows.
  const allWindows = await listBotWindows();
  for (const win of allWindows) {
    const visibleLines = await capturePaneVisible(win.index);
    if (detectDevChannelPrompt(visibleLines)) {
      console.log(`[watchdog] dev-channel startup prompt in "${win.name}" — auto-confirming`);
      await runShell(`tmux send-keys -t "${TMUX_SESSION}:${win.index}" "" Enter`);
    }
  }

  const activeSessions = await fetchActiveSessions(sql);
  if (activeSessions.length === 0) return;

  // One cheap query per poll cycle rather than one per session: which
  // sessions currently have a turn in progress (an open status message).
  // Idle-detection's `lastMessageAt` alone can't tell "operator sent
  // something 2h ago and it's still running" from "operator sent something
  // 2h ago and nothing has happened since" — this closes that gap.
  const inProgressSessionIds = await fetchSessionsWithOpenStatus(sql);

  // Build a lookup: project name → session
  const sessionByProject = new Map<string, ActiveSession>();
  for (const s of activeSessions) sessionByProject.set(s.project, s);

  // Prune states for sessions that are no longer active
  for (const name of states.keys()) {
    if (!sessionByProject.has(name)) states.delete(name);
  }

  // List actual tmux windows and panes to match sessions
  const [windows, panes] = await Promise.all([listBotWindows(), listBotPanes()]);
  const windowByName = new Map(windows.map((w) => [w.name, w.index]));

  for (const session of activeSessions) {
    const winName = session.project;

    // Primary: match by window name (dedicated-window mode)
    let tmuxTarget = windowByName.get(winName);

    // Fallback: match by project_path prefix among panes (split-pane mode)
    if (!tmuxTarget && session.projectPath) {
      const projPath = session.projectPath.replace(/\/$/, ""); // strip trailing slash
      const matched = panes.find(
        (p) => p.currentPath === projPath || p.currentPath.startsWith(projPath + "/"),
      );
      if (matched) tmuxTarget = matched.target;
    }

    if (!tmuxTarget) continue; // no tmux target for this project right now

    if (!states.has(winName)) {
      states.set(winName, { sessionId: session.sessionId, alerts: {} });
    } else {
      const existing = states.get(winName)!;
      if (existing.sessionId !== session.sessionId) {
        // The window name persisted but the session bound to it changed
        // underneath us (crash-restart, proj_start recreating a window with
        // the same project name, etc). A pending permission poll bound to
        // the old session must not fire tmux send-keys into whatever new
        // session now owns this window — invalidate it here.
        // pollPermissionResponse checks entry.resolvedAt on every iteration
        // and bails out without acting once it sees this (F-008).
        if (existing.pendingPermission && !existing.pendingPermission.resolvedAt) {
          console.warn(
            `[watchdog] session swap detected for window "${winName}" ` +
              `(was #${existing.sessionId}, now #${session.sessionId}) — ` +
              `invalidating pending permission ${existing.pendingPermission.requestId}`,
          );
          existing.pendingPermission.resolvedAt = Date.now();
        }
        existing.sessionId = session.sessionId;
        existing.pendingPermission = undefined;
        existing.alerts = {};
      }
    }
    const state = states.get(winName)!;

    // Skip windows already handling a permission prompt
    if (state.pendingPermission && !state.pendingPermission.resolvedAt) continue;

    const lines = await capturePane(tmuxTarget);
    const chat  = resolveChat(session);

    // Write last meaningful lines as pane_snapshot for live status display in Telegram
    await writePaneSnapshot(sql, session.sessionId, lines);

    // 0. "Development channels" startup warning — auto-confirm silently.
    //    run-cli.sh already handles this, but the watchdog acts as a fallback
    //    if the shell-side watcher races or times out (e.g. slow Claude startup,
    //    window recreation via proj_start). No Telegram message needed.
    const visibleLines = await capturePaneVisible(tmuxTarget);
    if (detectDevChannelPrompt(visibleLines)) {
      console.log(`[watchdog] dev-channel prompt in ${winName} — auto-confirming`);
      await runShell(`tmux send-keys -t "${TMUX_SESSION}:${tmuxTarget}" "" Enter`);
      continue;
    }

    // 0b. "Resume from summary vs full session" gate — Claude Code's own
    //     --continue checkpoint on a large/old session. Left untouched, the
    //     session just sits here until a human happens to notice and press
    //     Enter (observed today: keryx and vantage-frontend both frozen here
    //     for hours after an unrelated restart, looking indistinguishable
    //     from "not responding"). Auto-accept the recommended default
    //     (option 1, already highlighted) and tell the operator it happened,
    //     the same way category 5 (crash/restart) reports an auto-handled
    //     event rather than staying silent about it.
    if (detectResumePrompt(visibleLines)) {
      console.log(`[watchdog] resume-from-summary prompt in ${winName} — auto-confirming`);
      await runShell(`tmux send-keys -t "${TMUX_SESSION}:${tmuxTarget}" "" Enter`);
      const resumeChat = resolveChat(session);
      if (resumeChat && canAlert(state, "resume", RESUME_COOLDOWN_MS)) {
        await sendAlert(
          token, resumeChat.chatId,
          `🔄 <b>${escapeHtml(winName)}</b>: session hit Claude Code's "resume from summary" gate (grew large/old) — accepted the recommended option automatically, session is resuming now.`,
          resumeChat.forumExtra,
        );
        markAlerted(state, "resume");
      }
      continue;
    }

    // 1. Permission prompt (highest priority — needs immediate interaction).
    //    Use visible-only capture: dialogs in scroll-back are already answered.
    const perm = detectPermissionPrompt(visibleLines);
    if (perm) {
      await handlePermissionPrompt(sql, token, tmuxTarget, state, session, perm);
      continue; // don't process other detectors in the same tick
    }

    if (!chat) continue; // no chat to send alerts to — nothing else to do

    // 2. Stall detection — spinner visible but last_active is stale
    const staleness = Date.now() - session.lastActive.getTime();
    if (detectSpinner(lines) && staleness > STALL_THRESHOLD_MS) {
      if (canAlert(state, "stall", STALL_COOLDOWN_MS)) {
        const staleMin = Math.round(staleness / 60_000);
        console.warn(`[watchdog] stall in ${winName} (${staleMin} min since last_active)`);
        await sendAlert(
          token, chat.chatId,
          `⚠️ <b>${escapeHtml(winName)}</b>: session may be stuck\n` +
          `Last MCP activity: <b>${staleMin} min ago</b> — Claude is showing spinner but channel is not responding.`,
          chat.forumExtra,
          [{ text: "⚡ Interrupt", callback_data: `tmux:esc:${winName}` }],
        );
        markAlerted(state, "stall");
      }
    } else if (staleness < STALL_THRESHOLD_MS) {
      // Activity resumed — reset stall alert so next stall alerts again promptly
      state.alerts.stall = undefined;
    }

    // 3. Editor open (vim / nano)
    const editor = detectEditor(lines);
    if (editor) {
      if (canAlert(state, "editor", EDITOR_COOLDOWN_MS)) {
        console.warn(`[watchdog] editor open in ${winName}: ${editor}`);
        await sendAlert(
          token, chat.chatId,
          `📝 <b>${escapeHtml(winName)}</b>: ${editor} opened in terminal\n` +
          `Session is blocked until the editor is closed.`,
          chat.forumExtra,
          [{ text: "📝 Force close (`:q!`)", callback_data: `tmux:close_editor:${winName}` }],
        );
        markAlerted(state, "editor");
      }
    } else {
      state.alerts.editor = undefined; // reset when editor closes
    }

    // 4. Credential prompt
    const credPrompt = detectCredential(lines);
    if (credPrompt) {
      if (canAlert(state, "credential", CREDENTIAL_COOLDOWN_MS)) {
        console.warn(`[watchdog] credential prompt in ${winName}: ${credPrompt}`);
        await sendAlert(
          token, chat.chatId,
          `🔑 <b>${escapeHtml(winName)}</b>: credential prompt in terminal\n` +
          `<code>${escapeHtml(credPrompt)}</code>\n` +
          `Session is blocked — run-cli.sh is waiting for input.`,
          chat.forumExtra,
        );
        markAlerted(state, "credential");
      }
    } else {
      state.alerts.credential = undefined;
    }

    // 5. Crash / restart
    const exitCode = detectCrash(lines);
    if (exitCode !== null) {
      if (canAlert(state, "crash", CRASH_COOLDOWN_MS)) {
        console.warn(`[watchdog] crash in ${winName}: exit code ${exitCode}`);
        await sendAlert(
          token, chat.chatId,
          `💥 <b>${escapeHtml(winName)}</b>: Claude Code exited (code ${exitCode})\n` +
          `run-cli.sh is restarting automatically.`,
          chat.forumExtra,
        );
        markAlerted(state, "crash");
      }
    }

    // 6. Idle — no message in >2h and no turn in progress. Reminds with a
    // Stop button, updating one message instead of posting a new one each
    // cooldown tick, and stops nagging after IDLE_MAX_REMINDERS ignored
    // reminders. Never stops anything itself. P-2.3a (docs/requirements/
    // keryx-adoption-2026-08-12/policies.md) requires an autonomous actor to
    // hold a declared standing grant before acting unattended, and none
    // exists today — the button routes through the same operator-confirmed
    // proj_stop flow /projects already uses (bot/commands/projects.ts),
    // fixed today to say "Остановить" and to give 10 minutes to tap it,
    // rather than granting the watchdog its own unattended stop power.
    if (
      session.projectId !== null
      && !inProgressSessionIds.has(session.sessionId)
      && !detectSpinner(lines)
      && (session.lastMessageAt === null || Date.now() - session.lastMessageAt.getTime() > IDLE_THRESHOLD_MS)
    ) {
      const count = state.idleAlertCount ?? 0;
      if (count < IDLE_MAX_REMINDERS && canAlert(state, "idle", IDLE_COOLDOWN_MS)) {
        const idleFor = session.lastMessageAt
          ? Math.round((Date.now() - session.lastMessageAt.getTime()) / 3_600_000)
          : null;
        console.warn(`[watchdog] idle in ${winName} (${idleFor !== null ? `${idleFor}h since last message` : "no messages ever queued"}), reminder ${count + 1}/${IDLE_MAX_REMINDERS}`);
        const text =
          `💤 <b>${escapeHtml(winName)}</b>: idle ${idleFor !== null ? `${idleFor}h+` : "since it started"}, nothing queued.\n` +
          `Stop it to free the slot, or leave it — this is a reminder, not an action. ` +
          `(${count + 1}/${IDLE_MAX_REMINDERS}${count + 1 === IDLE_MAX_REMINDERS ? ", last one" : ""})`;
        const buttons = [{ text: `⏹ Stop ${winName}`, callback_data: `proj:stop:${session.projectId}` }];
        if (count === 0 || state.idleAlertMessageId === undefined) {
          const res = await telegramPost(token, "sendMessage", {
            chat_id: Number(chat.chatId),
            text,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [buttons] },
            ...chat.forumExtra,
          });
          state.idleAlertMessageId = (res.result as { message_id?: number } | undefined)?.message_id;
        } else {
          await editTelegramMessage(token, chat.chatId, state.idleAlertMessageId, text, buttons);
        }
        state.idleAlertCount = count + 1;
        markAlerted(state, "idle");
      }
    } else if (state.alerts.idle !== undefined && (inProgressSessionIds.has(session.sessionId) || detectSpinner(lines))) {
      // Activity resumed — reset so the next idle stretch alerts promptly
      // instead of waiting out IDLE_COOLDOWN_MS from the last one, and starts
      // a fresh reminder thread rather than editing the resolved one.
      state.alerts.idle = undefined;
      state.idleAlertMessageId = undefined;
      state.idleAlertCount = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Start the watchdog. Returns immediately; runs the poll loop as a background task. */
export function startTmuxWatchdog(sql: postgres.Sql, token: string): void {
  const states = new Map<string, WindowState>();
  console.log("[watchdog] started (poll interval: 5 s)");

  const loop = async () => {
    while (true) {
      try {
        await pollWindows(sql, token, states);
      } catch (err: any) {
        console.error("[watchdog] poll error:", err?.message);
      }
      await Bun.sleep(POLL_INTERVAL_MS);
    }
  };

  loop().catch((err) => console.error("[watchdog] fatal:", err?.message));
}
