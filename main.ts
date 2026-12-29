import { CONFIG } from "./config.ts";
import { migrate, sql } from "./memory/db.ts";
import { createBot } from "./bot/bot.ts";
import { startMcpHttpServer } from "./mcp/server.ts";
import { stopAllTimers } from "./memory/summarizer.ts";
import { runCleanup } from "./cleanup/runner.ts";
import { permissionService, PERMISSION_STALE_AFTER_MS } from "./services/permission-service.ts";
import { recoverStaleStatusMessages, recoverStaleVoiceStatusMessages, deliverPendingReplies, startPendingReplyRecoveryWorker } from "./channel/recovery.ts";
import "./adapters/index.ts"; // Register all CLI adapters at startup

const DRY_RUN = process.env.DRY_RUN === "true";

function startCleanupTimer() {
  const INTERVAL = 60 * 60 * 1000; // 1 hour
  runCleanup(DRY_RUN, true); // run once at startup — skip markStale to let clients reconnect
  return setInterval(() => runCleanup(DRY_RUN), INTERVAL);
}

async function main() {
  console.log("[main] starting helyx...");

  // 1. Database migrations
  await migrate();

  // Expire only the permissions nobody can still be waiting on. The poller for a
  // request lives in the channel process on the host, not here, and survives a
  // bot restart — expiring a live one makes its Allow button answer "Already
  // handled" while Claude waits out the timeout and is denied.
  const expired = await permissionService.expireStale(PERMISSION_STALE_AFTER_MS);
  if (expired > 0) console.log(`[main] expired ${expired} stale pending permission(s)`);

  // Recover stale status messages and undelivered replies from crashed channel processes
  await recoverStaleStatusMessages(sql, CONFIG.TELEGRAM_BOT_TOKEN);
  await recoverStaleVoiceStatusMessages(sql, CONFIG.TELEGRAM_BOT_TOKEN);
  await deliverPendingReplies(sql, CONFIG.TELEGRAM_BOT_TOKEN);

  // Alongside the startup-only recovery above: a bounded periodic worker so a
  // reply that fails *after* startup no longer waits for the next restart to
  // be retried (flow 065 AC4).
  const pendingReplyRecoveryWorker = startPendingReplyRecoveryWorker(sql, CONFIG.TELEGRAM_BOT_TOKEN);

  // Security check — fail fast if no access control is configured
  if (CONFIG.ALLOWED_USERS.length === 0 && !CONFIG.ALLOW_ALL_USERS) {
    console.error(
      "[main] FATAL: ALLOWED_USERS is not set and ALLOW_ALL_USERS is not 'true'.\n" +
      "  Set ALLOWED_USERS=<your_telegram_id> in .env, or set ALLOW_ALL_USERS=true to explicitly allow all users."
    );
    process.exit(1);
  }
  if (CONFIG.ALLOW_ALL_USERS) {
    console.warn("[main] ⚠ ALLOW_ALL_USERS=true — bot is open to ALL Telegram users");
  }

  // 2. Create Telegram bot
  const bot = createBot();

  // 3. Start MCP HTTP server
  const httpServer = startMcpHttpServer(bot);

  // 5. Start cleanup timer
  const cleanupTimer = startCleanupTimer();

  async function registerBotCommands() {
    await bot.api.setMyCommands([
      { command: "menu",        description: "All commands grouped by category" },
      { command: "projects",    description: "List projects (Start/Stop)" },
      { command: "providers",   description: "LLM providers (add/remove)" },
      { command: "project_add", description: "Register a new project" },
      { command: "sessions",  description: "List sessions" },
      { command: "now",       description: "What the session is doing right now" },
      { command: "switch",    description: "Switch session" },
      { command: "resume",    description: "Resume with context briefing" },
      { command: "model",     description: "Switch Claude model" },
      { command: "remember",  description: "Save to memory" },
      { command: "recall",    description: "Search memory" },
      { command: "pending",   description: "Pending CLI permissions" },
      { command: "interrupt", description: "Interrupt current Claude session" },
      { command: "system",    description: "System control (start/stop/bounce/restart)" },
      { command: "restart_docker", description: "Restart the containers" },
      { command: "restart_host",   description: "Restart sessions and everything outside Docker" },
      { command: "help",      description: "Help" },
    ], { scope: { type: "all_private_chats" } }).catch((err) => console.error("[main] failed to set private commands:", err));
    await bot.api.setMyCommands([
      { command: "menu",          description: "All commands" },
      { command: "projects",      description: "List projects (Start/Stop/⚙️)" },
      { command: "providers",     description: "LLM providers (add/remove)" },
      { command: "project_add",   description: "Register a new project" },
      { command: "interrupt",     description: "Interrupt current Claude session" },
      { command: "project_facts", description: "Show project knowledge facts" },
      { command: "project_scan",  description: "Scan project for knowledge" },
      { command: "remember",      description: "Save to memory" },
      { command: "recall",        description: "Search memory" },
      { command: "system",        description: "System control" },
      // `/now` reads the session's own record and answers at once, so it works
      // in a topic where asking the session would mean waiting for it.
      { command: "now",           description: "What the session is doing right now" },
      { command: "restart_docker", description: "Restart the containers" },
      { command: "restart_host",   description: "Restart sessions and everything outside Docker" },
      { command: "status",        description: "Bot health" },
      { command: "help",          description: "Help" },
    ], { scope: { type: "all_group_chats" } }).catch((err) => console.error("[main] failed to set group commands:", err));
  }

  // 6. Start Telegram transport
  if (CONFIG.TELEGRAM_TRANSPORT === "webhook") {
    try {
      await bot.api.setWebhook(CONFIG.TELEGRAM_WEBHOOK_URL, {
        secret_token: CONFIG.TELEGRAM_WEBHOOK_SECRET || undefined,
        allowed_updates: ["message", "callback_query", "poll_answer"],
      });
      console.log(`[main] webhook registered at ${CONFIG.TELEGRAM_WEBHOOK_URL}`);
    } catch (err: any) {
      console.warn(`[main] setWebhook failed (${err?.message}) — continuing anyway, will retry on next restart`);
    }
    await bot.init();
    console.log(`[main] bot @${bot.botInfo.username} is running (webhook)`);
    await registerBotCommands();
  } else {
    console.log("[main] starting Telegram polling...");
    bot.start({
      onStart: async () => {
        console.log(`[main] bot @${bot.botInfo.username} is running (polling)`);
        await registerBotCommands();
      },
    });
  }

  // Graceful shutdown with request drain
  const shutdown = async () => {
    console.log("[main] shutting down...");
    clearInterval(cleanupTimer);
    pendingReplyRecoveryWorker.stop();
    stopAllTimers();

    // Stop accepting new connections, drain in-flight requests (5s timeout)
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      setTimeout(resolve, 5000);
    });

    if (CONFIG.TELEGRAM_TRANSPORT === "webhook") {
      await bot.api.deleteWebhook().catch(() => {});
    } else {
      await bot.stop();
    }
    await sql.end();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

process.on("unhandledRejection", (reason) => {
  console.error("[main] unhandledRejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[main] uncaughtException:", err);
});

main().catch((err) => {
  console.error("[main] fatal:", err);
  process.exit(1);
});
