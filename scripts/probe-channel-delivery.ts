#!/usr/bin/env bun
/**
 * Does Claude Code leave a record of the Telegram messages helyx hands it?
 *
 * `message_queue.delivered` is set when `mcp.notification()` resolves, which
 * means "written to the transport", not "seen": Claude Code does not
 * acknowledge channel events and drops them silently when the channel is not
 * loaded. Real delivery proof needs something Claude Code itself writes down
 * that carries our `message_id`. This probe finds out whether the session
 * transcript is that something, before anything is built on top of it.
 *
 * Read-only. It prints counts, entry shapes, timestamps and Telegram message
 * ids. It never prints message text, chat ids or names.
 *
 * It imports nothing from this repository, so it can be run from a copy:
 *
 *   bun scripts/probe-channel-delivery.ts [--days 14] [--no-db]
 *   bun scripts/probe-channel-delivery.ts --wait 100
 *
 * `--wait` only waits. It keeps a turn busy inside one silent tool call, so a
 * second Telegram message can be sent while Claude is mid-turn.
 */

import { spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const CHANNEL_TAG_RE = /<channel\s[^>]*>/g;
const HELYX_SOURCE_RE = /\ssource="[^"]*helyx-channel[^"]*"/;

export interface ChannelTag {
  messageId: string | null;
  chatId: string | null;
}

/** The helyx-channel tags in a piece of text, as Claude Code renders them. */
export function channelTags(text: string): ChannelTag[] {
  const tags: ChannelTag[] = [];
  for (const [tag] of text.matchAll(CHANNEL_TAG_RE)) {
    if (!HELYX_SOURCE_RE.test(tag)) continue;
    tags.push({
      messageId: /\smessage_id="([^"]+)"/.exec(tag)?.[1] ?? null,
      chatId: /\schat_id="([^"]+)"/.exec(tag)?.[1] ?? null,
    });
  }
  return tags;
}

/**
 * Every string in an entry that could be an incoming message.
 *
 * Tool calls, tool results and assistant output are left out: a session working
 * on helyx itself reads and writes files that quote these tags, and counting
 * those would prove delivery of messages nobody sent.
 */
function incomingStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) incomingStrings(item, out);
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.type === "tool_result" || record.type === "tool_use") return out;
    for (const [key, item] of Object.entries(record)) {
      if (key !== "toolUseResult") incomingStrings(item, out);
    }
  }
  return out;
}

export interface Sighting extends ChannelTag {
  /** Where in the transcript the tag was, e.g. `user` or `attachment/queued_command`. */
  shape: string;
  /**
   * `queued` is Claude Code's own waiting line: the message reached the process
   * but not yet the conversation, so on its own it does not prove "seen".
   */
  stage: "queued" | "conversation";
  timestamp: string | null;
}

/** The channel messages one transcript entry records. */
export function sightings(entry: Record<string, unknown>): Sighting[] {
  const type = typeof entry.type === "string" ? entry.type : "unknown";
  if (type === "assistant") return [];

  const attachment = entry.attachment as { type?: unknown } | undefined;
  const origin = entry.origin as { kind?: unknown } | undefined;
  const parts = [type];
  if (typeof entry.operation === "string") parts.push(entry.operation);
  if (typeof attachment?.type === "string") parts.push(attachment.type);
  let shape = parts.join("/");
  if (typeof origin?.kind === "string") shape += ` origin=${origin.kind}`;
  if (entry.isMeta === true) shape += " meta";

  const inConversation = type === "user" || type === "attachment";
  const seen = new Set<string>();
  const out: Sighting[] = [];
  for (const text of incomingStrings(entry)) {
    for (const tag of channelTags(text)) {
      const key = `${tag.chatId}:${tag.messageId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ...tag,
        shape,
        stage: inConversation ? "conversation" : "queued",
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : null,
      });
    }
  }
  return out;
}

export interface QueueRow {
  chatId: string;
  messageId: string;
  hasAttachments: boolean;
}

export type Outcome = "conversation" | "queued-only" | "no-trace";

/** What the transcripts say about each row helyx marked `delivered`. */
export function compare(rows: QueueRow[], found: Sighting[]): Array<{ row: QueueRow; outcome: Outcome }> {
  const conversation = new Set<string>();
  const queued = new Set<string>();
  for (const s of found) {
    (s.stage === "conversation" ? conversation : queued).add(`${s.chatId}:${s.messageId}`);
  }
  return rows.map((row) => {
    const key = `${row.chatId}:${row.messageId}`;
    const outcome: Outcome = conversation.has(key) ? "conversation" : queued.has(key) ? "queued-only" : "no-trace";
    return { row, outcome };
  });
}

async function transcriptsSince(root: string, cutoffMs: number): Promise<string[]> {
  const projects = join(root, "projects");
  const files: string[] = [];
  for (const dir of await readdir(projects).catch(() => [] as string[])) {
    for (const file of await readdir(join(projects, dir)).catch(() => [] as string[])) {
      if (!file.endsWith(".jsonl")) continue;
      const path = join(projects, dir, file);
      const info = await stat(path).catch(() => null);
      if (info?.isFile() && info.mtimeMs >= cutoffMs) files.push(path);
    }
  }
  return files;
}

/** Rows marked delivered in the last day; older ones are removed by the cleanup job. */
function deliveredRows(): QueueRow[] | string {
  const container = process.env.HELYX_PG_CONTAINER || "helyx-postgres-1";
  const query =
    "SELECT chat_id, message_id, (attachments IS NOT NULL)::int FROM message_queue " +
    "WHERE delivered AND message_id ~ '^[0-9]+$' AND created_at > now() - interval '24 hours'";
  const res = spawnSync(
    "docker",
    ["exec", container, "psql", "-U", "helyx", "-d", "helyx", "-At", "-F", "\t", "-c", query],
    { encoding: "utf8", timeout: 20_000 },
  );
  if (res.status !== 0) return (res.stderr || res.error?.message || "docker exec failed").trim().split("\n")[0];
  return res.stdout.split("\n").filter(Boolean).map((line) => {
    const [chatId, messageId, attachments] = line.split("\t");
    return { chatId, messageId, hasAttachments: attachments === "1" };
  });
}

function flag(args: string[], name: string): number | null {
  const at = args.indexOf(name);
  if (at === -1) return null;
  const value = Number(args[at + 1]);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`${name} needs a positive number`);
    process.exit(2);
  }
  return value;
}

async function main(args: string[]): Promise<void> {
  const wait = flag(args, "--wait");
  if (wait !== null) {
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    console.log(`waited ${wait}s`);
    return;
  }

  const days = flag(args, "--days") ?? 14;
  const cutoffMs = Date.now() - days * 86_400_000;
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const version = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: 10_000 });
  const files = await transcriptsSince(root, cutoffMs);

  const found: Sighting[] = [];
  let unreadable = 0;
  for (const file of files) {
    const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes("<channel ")) continue;
      try {
        found.push(...sightings(JSON.parse(line)));
      } catch {
        unreadable++; // a line still being written, or not JSON
      }
    }
  }

  console.log("helyx channel delivery probe");
  console.log(`claude: ${version.stdout?.trim() || "not found"}`);
  console.log(`transcripts read: ${files.length} (last ${days} days), unreadable lines: ${unreadable}`);
  console.log(`channel messages found: ${found.length}`);

  const shapes = new Map<string, { total: number; withId: number }>();
  for (const s of found) {
    const key = `[${s.stage}] ${s.shape}`;
    const count = shapes.get(key) ?? { total: 0, withId: 0 };
    count.total++;
    if (s.messageId) count.withId++;
    shapes.set(key, count);
  }
  console.log("\nby entry shape:");
  for (const [key, count] of [...shapes].sort((a, b) => b[1].total - a[1].total)) {
    console.log(`  ${key}: ${count.total}, with message_id: ${count.withId}`);
  }
  if (shapes.size === 0) console.log("  none");

  console.log("\nlast 15:");
  const recent = found.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? "")).slice(-15);
  for (const s of recent) {
    console.log(`  ${s.timestamp ?? "no time"} id=${s.messageId ?? "missing"} [${s.stage}] ${s.shape}`);
  }

  if (args.includes("--no-db")) return;
  console.log("\nrows helyx marked delivered in the last 24h:");
  const rows = deliveredRows();
  if (typeof rows === "string") {
    console.log(`  database not checked: ${rows}`);
    return;
  }
  const tally = new Map<string, number>();
  for (const { row, outcome } of compare(rows, found)) {
    const key = `${outcome}${row.hasAttachments ? " (with attachment)" : ""}`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  console.log(`  total: ${rows.length}`);
  for (const [key, count] of tally) console.log(`  ${key}: ${count}`);
}

if (import.meta.main) await main(process.argv.slice(2));
