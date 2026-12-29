#!/usr/bin/env bun
/**
 * Does Claude Code leave a record of the Telegram messages helyx hands it?
 *
 * `message_queue.delivered` is set when `mcp.notification()` resolves, which
 * means "written to the transport", not "seen": Claude Code does not
 * acknowledge channel events and drops them silently when the channel is not
 * loaded. Real delivery proof needs something Claude Code itself writes down
 * that carries our `message_id`. `channel/delivery-proof.ts` relies on the session
 * transcript for that. Run this when a Claude Code release may have changed the
 * format: if new messages stop showing up as `seen`, the proof has stopped working.
 *
 * Read-only. It prints counts, entry shapes, timestamps and Telegram message
 * ids. It never prints message text, chat ids or names.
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
import { sightings, type Sighting } from "../utils/channel-sightings.ts";

export interface QueueRow {
  chatId: string;
  messageId: string;
  hasAttachments: boolean;
}

export type Outcome = "seen" | "queued-only" | "no-trace";

/** What the transcripts say about each row helyx marked `delivered`. */
export function compare(rows: QueueRow[], found: Sighting[]): Array<{ row: QueueRow; outcome: Outcome }> {
  const seen = new Set<string>();
  const queued = new Set<string>();
  for (const s of found) {
    if (s.stage === "other") continue;
    (s.stage === "seen" ? seen : queued).add(`${s.chatId}:${s.messageId}`);
  }
  return rows.map((row) => {
    const key = `${row.chatId}:${row.messageId}`;
    const outcome: Outcome = seen.has(key) ? "seen" : queued.has(key) ? "queued-only" : "no-trace";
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
