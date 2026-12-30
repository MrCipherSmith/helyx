/**
 * channel/index.ts — entry point for the Claude Code stdio channel adapter.
 *
 * Wires together session, permissions, tools, status, and poller modules.
 * All mutable state lives in class instances; this file orchestrates startup/shutdown.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { NotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import postgres from "postgres";
import { basename } from "path";

import { SessionManager, LiveOwnerExistsError } from "./session.ts";
import { StatusManager } from "./status.ts";
import { PermissionHandler } from "./permissions.ts";
import { MessageQueuePoller } from "./poller.ts";
import { setAsideStaleMessages } from "./stale-messages.ts";
import { sendTelegramMessage } from "./telegram.ts";
import { DeliveryProof } from "./delivery-proof.ts";
import { SkillEvaluator } from "./skill-evaluator.ts";
import { registerTools } from "./tools.ts";
import { CHANNEL_INSTRUCTIONS } from "./reply-rule.ts";
import { channelLogger } from "../logger.ts";

// --- Env ---
const ChannelEnvSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  OLLAMA_URL: z.string().default("http://localhost:11434"),
  EMBEDDING_MODEL: z.string().default("nomic-embed-text"),
  BOT_API_URL: z.string().default("http://localhost:3847"),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  CHANNEL_SOURCE: z.enum(["remote", "local"]).optional(),
  IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),
  GOODAI_BASE_PATH: z.string().optional(),
  HOME: z.string().default("/root"),
});

const channelEnvResult = ChannelEnvSchema.safeParse(process.env);
if (!channelEnvResult.success) {
  for (const issue of channelEnvResult.error.issues) {
    channelLogger.fatal({ field: issue.path.join("."), message: issue.message }, "config error");
  }
  process.exit(1);
}
const ENV = channelEnvResult.data;

// --- MCP server ---
const PermissionRequestSchema = NotificationSchema.extend({
  method: z.literal("notifications/claude/channel/permission_request"),
  params: z.object({
    request_id: z.string(),
    tool_name: z.string().optional(),
    description: z.string().optional(),
    input_preview: z.string().optional(),
  }).passthrough(),
});

const mcp = new Server(
  { name: "helyx-channel", version: "0.1.0" },
  {
    capabilities: {
      tools: {},
      experimental: {
        "claude/channel": {},
        "claude/channel/permission": {},
      },
    },
    // The client puts this in the system prompt, so the rule is in context
    // before the session has read a single file — including in projects whose
    // CLAUDE.md has never heard of Telegram. See channel/reply-rule.ts.
    instructions: CHANNEL_INSTRUCTIONS,
  },
);

// --- DB ---
const sql = postgres(ENV.DATABASE_URL, { max: 3 });

// --- Project ---
const projectName = basename(process.cwd());
const projectPath = process.cwd();
const channelSource: "remote" | "local" | null =
  ENV.CHANNEL_SOURCE === "remote" ? "remote" :
  ENV.CHANNEL_SOURCE === "local" ? "local" :
  null;

// --- Forum config (mutable — loaded after session resolve) ---
let forumChatId: string | null = null;
let forumTopicId: number | null = null;

// --- Voice reply flag (set by poller, read by tools) ---
let forceVoice = false;

// --- Pending incoming Telegram message_id per chat (set by poller, read by reply tool) ---
// Tracks which original Telegram message is being processed so reply() can set ✅ on it.
const pendingMsgIds = new Map<string, number>();

// --- Session ---
const sessionMgr = new SessionManager({
  sql,
  projectName,
  projectPath,
  channelSource,
  botApiUrl: ENV.BOT_API_URL,
  idleTimeoutMs: ENV.IDLE_TIMEOUT_MS,
});

// --- Status ---
const statusMgr = new StatusManager({
  sql,
  sessionId: () => sessionMgr.sessionId,
  sessionName: () => sessionMgr.sessionName,
  projectName,
  projectPath,
  token: () => ENV.TELEGRAM_BOT_TOKEN,
  forumChatId: () => forumChatId,
  forumTopicId: () => forumTopicId,
});

// --- Permissions ---
const permHandler = new PermissionHandler(
  {
    sql,
    mcp,
    sessionId: () => sessionMgr.sessionId,
    projectPath,
    token: () => ENV.TELEGRAM_BOT_TOKEN,
    homeDir: ENV.HOME,
    forumChatId: () => forumChatId,
    forumTopicId: () => forumTopicId,
  },
  statusMgr,
);

mcp.setNotificationHandler(PermissionRequestSchema, async (notification: any) => {
  const params = notification.params ?? notification;
  await permHandler.handle(params);
});

// --- Delivery proof ---
const deliveryProof = new DeliveryProof({ sql, projectPath, token: () => ENV.TELEGRAM_BOT_TOKEN });

// --- Tools ---
const triggerSummarize = () => sessionMgr.triggerSummarize();

registerTools(
  {
    sql,
    mcp,
    sessionId: () => sessionMgr.sessionId,
    sessionName: () => sessionMgr.sessionName,
    projectPath,
    token: () => ENV.TELEGRAM_BOT_TOKEN,
    ollamaUrl: ENV.OLLAMA_URL,
    embeddingModel: ENV.EMBEDDING_MODEL,
    forumChatId: () => forumChatId,
    forumTopicId: () => forumTopicId,
    forceVoice: () => forceVoice,
    incomingTgMsgId: (chatId) => pendingMsgIds.get(chatId) ?? null,
    deliveryProof,
  },
  statusMgr,
  () => sessionMgr.touchIdleTimer(triggerSummarize),
);

// --- Skill Evaluator ---
const skillEval = new SkillEvaluator();
// Load asynchronously — if registry not found, hints are simply skipped
skillEval.load(ENV.HOME, ENV.GOODAI_BASE_PATH).catch(() => {});

// --- Poller ---
const poller = new MessageQueuePoller(
  {
    sql,
    mcp,
    sessionId: () => sessionMgr.sessionId,
    pollIntervalMs: 500,
    databaseUrl: ENV.DATABASE_URL,
    setForceVoice: (v) => { forceVoice = v; },
    setIncomingTgMsgId: (chatId, msgId) => {
      if (msgId !== null) pendingMsgIds.set(chatId, msgId);
      else pendingMsgIds.delete(chatId);
    },
    deliveryProof,
  },
  statusMgr,
  () => sessionMgr.touchIdleTimer(triggerSummarize),
  skillEval,
);

// --- Main ---
async function main() {
  await sessionMgr.resolve();
  await sessionMgr.releaseOrphanedClaims().catch((err) =>
    channelLogger.warn({ err }, "could not release orphaned message claims"),
  );

  if (sessionMgr.sessionId !== null) {
    await deliveryProof.restore(sessionMgr.sessionId).catch((err) =>
      channelLogger.warn({ err }, "could not restore messages awaiting confirmation"),
    );
  }

  // Load forum config: forum_chat_id from bot_config, forum_topic_id from projects table
  try {
    const configRows = await sql`SELECT value FROM bot_config WHERE key = 'forum_chat_id'`;
    const rawChatId = configRows[0]?.value as string | undefined;
    if (rawChatId && rawChatId.length > 0) {
      forumChatId = rawChatId;
      const projectRows = await sql`SELECT forum_topic_id FROM projects WHERE path = ${projectPath}`;
      const rawTopicId = projectRows[0]?.forum_topic_id as number | null | undefined;
      if (rawTopicId) {
        forumTopicId = rawTopicId;
        channelLogger.info({ forumChatId, forumTopicId }, "forum mode active");
      }
    }
  } catch {
    // bot_config table may not exist yet (pre-migration) — silently skip
  }

  if (sessionMgr.sessionId !== null && channelSource === "remote") {
    try {
      const res = await fetch(`${ENV.BOT_API_URL}/api/sessions/expect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sessionMgr.sessionId, project_path: projectPath }),
      });
      if (res.ok) {
        channelLogger.info({ sessionId: sessionMgr.sessionId }, "registered expect for session");
      } else {
        channelLogger.warn({ sessionId: sessionMgr.sessionId, status: res.status }, "expect registration failed");
      }
    } catch (err: any) {
      channelLogger.error({ err }, "expect registration error");
    }
  }

  // After the forum config, so the notice lands in the project's topic, and
  // before the poller, which would deliver these rows.
  if (sessionMgr.sessionId !== null) {
    await setAsideStaleMessages(sql, sessionMgr.sessionId, async (chatId, text) => {
      if (!ENV.TELEGRAM_BOT_TOKEN) return false;
      const topic = forumTopicId && chatId === forumChatId ? { message_thread_id: forumTopicId } : {};
      const sent = await sendTelegramMessage(ENV.TELEGRAM_BOT_TOKEN, chatId, text, topic);
      return sent.ok;
    }).catch((err) => channelLogger.warn({ err }, "could not set aside stale messages"));
  }

  await permHandler.loadAutoApproveRules();

  const transport = new StdioServerTransport();
  await mcp.connect(transport);
  channelLogger.info({ sessionId: sessionMgr.sessionId }, "connected to Claude Code via stdio");

  poller.start();

  // Renew session lease + last_active every 20s (lease TTL is 1 min, three heartbeats of margin).
  // If the lease was stolen by a newer channel.ts (e.g. after rapid Stop/Start), exit so
  // only one process polls the session — preventing concurrent duplicate message delivery.
  const HEARTBEAT_INTERVAL_MS = 20_000;
  let heartbeatFailCount = 0;
  const heartbeatTimer = setInterval(async () => {
    if (sessionMgr.sessionId === null) return;
    let leaseHeld: boolean;
    try {
      leaseHeld = await sessionMgr.renewLease();
      heartbeatFailCount = 0;
    } catch (err) {
      heartbeatFailCount++;
      // Stay, however long the database is away. Nothing respawns this process
      // while `claude` is alive, so leaving on an outage turned a short database
      // restart into every session losing Telegram until a human bounced it.
      // Ownership stays safe: the first renewal that reaches the database says
      // whether another channel took the lease, and that still ends this one.
      channelLogger.warn({ err, failCount: heartbeatFailCount }, "heartbeat: DB error renewing lease — will retry");
      return;
    }
    if (!leaseHeld) {
      channelLogger.warn("lease lost on heartbeat — exiting to yield to new owner");
      leave(1);
    }
    // Re-register expect so a fresh one is always available (idempotent with Map-based queue).
    // Guards against the race where the transport initialized before channel.ts had time to push
    // the first expect, and the TTL expired before any tool call triggered a retry.
    if (channelSource === "remote" && sessionMgr.sessionId !== null) {
      fetch(`${ENV.BOT_API_URL}/api/sessions/expect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sessionMgr.sessionId, project_path: projectPath }),
      }).catch(() => {});
    }
  }, HEARTBEAT_INTERVAL_MS);

  // Refresh forum topic ID on its own faster cadence, separate from the lease
  // heartbeat above. `reply` (tools.ts) and permission prompts (permissions.ts)
  // already query this fresh per call, but status.ts's getForumTarget() reads
  // straight from the module-level cache below (its stateKey() is synchronous
  // and used inside sync closures, so it can't await a DB query per call).
  // A recreated/reassigned topic would otherwise leave status messages
  // addressed to the old topic for up to HEARTBEAT_INTERVAL_MS — Telegram
  // accepts the send and silently files it in General instead of rejecting it.
  const FORUM_REFRESH_INTERVAL_MS = 10_000;
  const forumRefreshTimer = setInterval(async () => {
    if (!forumChatId) return;
    try {
      const rows = await sql`SELECT forum_topic_id FROM projects WHERE path = ${projectPath}`;
      forumTopicId = rows[0]?.forum_topic_id ?? null;
    } catch { /* non-critical */ }
  }, FORUM_REFRESH_INTERVAL_MS);

  /**
   * Leave, and mean it.
   *
   * The deadline is armed before the graceful path is even started, because
   * the graceful path is what failed. `shutdown()` awaits `markDisconnected()`
   * and `sql.end()`, and the reason it is being called is usually that
   * Postgres is unreachable — so both awaits can hang, and a deadline chained
   * to their settlement never arms. The process then lives on in the worst
   * possible shape: the poller stopped, but the MCP transport and every status
   * timer still running, so the status message keeps painting the session's
   * work while `reply` dies on the first `ctx.sql` before a byte reaches
   * Telegram. That is the "answer visible in the status, nothing in the topic"
   * report, and it fires on every restart of the stack.
   *
   * `unref()` so a channel that shuts down cleanly is not held open for ten
   * seconds by its own escape hatch.
   */
  const leave = (code: number) => {
    setTimeout(() => {
      channelLogger.error("shutdown did not finish in time — exiting hard");
      process.exit(code);
    }, 10_000).unref();
    shutdown(code).catch(() => process.exit(code));
  };

  let shuttingDown = false;
  // Takes the exit code the caller intended, rather than always exiting 0.
  // `leave(1)`'s two callers (heartbeat DB error, lease lost) are error
  // conditions that need a non-zero exit for anything watching the process
  // to tell them apart from a clean shutdown; the signal/stdin handlers below
  // call it with no argument, which keeps the historical "exit 0 on a normal
  // signal-driven stop" behavior.
  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    poller.stop();
    deliveryProof.stop();
    clearInterval(heartbeatTimer);
    clearInterval(forumRefreshTimer);
    sessionMgr.clearIdleTimer();

    await sessionMgr.markDisconnected();
    await sql.end();
    process.exit(code);
  };

  process.on("SIGINT", () => shutdown());
  process.on("SIGTERM", () => shutdown());
  // What `tmux kill-window` sends. Unhandled, it killed the channel with the
  // lease still held, and the replacement had to wait the lease out.
  process.on("SIGHUP", () => leave(0));
  process.stdin.on("close", () => shutdown());
  process.stdin.on("end", () => shutdown());
}

main().catch(async (err) => {
  if (err instanceof LiveOwnerExistsError) {
    // Not a failure: this process never held the lease, so there is nothing
    // to mark disconnected and no notification queue it was ever polling.
    // Exiting quietly here — rather than falling through to the fatal path —
    // is the fix; the loud "force-stealing lease" this replaces was the bug.
    channelLogger.info({ sessionId: err.sessionId }, "exiting without becoming channel owner — a live one already exists");
    await sql.end().catch(() => {});
    process.exit(0);
  }
  channelLogger.fatal({ err }, "channel fatal error");
  await Promise.race([
    (async () => {
      await sessionMgr.markDisconnected();
      await sql.end();
    })(),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error("cleanup timeout")), 8_000)),
  ]).catch(() => {});
  process.exit(1);
});
