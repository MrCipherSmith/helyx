#!/usr/bin/env bun
/**
 * Tell the operator, once, that Claude Code has a version this host has not run.
 *
 * Started in the background by run-cli.sh before every launch. Its output goes
 * to the session's log, and no failure here may affect the session.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { forgetClaudeVersion, newVersionMessage, noteClaudeVersion, parseClaudeVersion } from "../utils/claude-version.ts";

const TIMEOUT_MS = 15_000;
const STATE_DIR = join(homedir(), ".claude", "helyx-claude-versions");

function log(message: string): void {
  console.log(`[claude-version] ${message}`);
}

async function send(text: string): Promise<void> {
  const { TELEGRAM_BOT_TOKEN: token, SUPERVISOR_CHAT_ID: chatId, SUPERVISOR_TOPIC_ID: topicId } = process.env;
  if (!token || !chatId) {
    log("SUPERVISOR_CHAT_ID or TELEGRAM_BOT_TOKEN is not set, no message sent");
    return;
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(Number(topicId) > 0 ? { message_thread_id: Number(topicId) } : {}),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Telegram answered ${res.status}`);
}

async function main(): Promise<void> {
  const claude = Bun.which("claude");
  if (!claude) return log("claude is not on PATH");

  const proc = Bun.spawnSync([claude, "--version"], { timeout: TIMEOUT_MS });
  const version = parseClaudeVersion(proc.stdout.toString());
  if (!version) return log("could not read the version from claude --version");

  const note = noteClaudeVersion(STATE_DIR, version);
  if (note.status === "known") return;
  if (note.status === "baseline") return log(`${version} recorded as the first version on this host`);

  log(`${note.previous} -> ${version}`);
  try {
    await send(newVersionMessage(version, note.previous, realpathSync(claude)));
  } catch (err) {
    forgetClaudeVersion(STATE_DIR, version);
    throw err;
  }
}

// Only the name: a fetch error can carry the request URL, and the bot token is in it.
await main().catch((err) => log(`failed: ${err instanceof Error ? err.name : "unknown error"}`));
