/**
 * The lease, the heartbeat and everything that watches them are five numbers in
 * four files that only mean something together. Changing one alone is how a
 * session ends up stolen from a live owner or flagged dead while it is renewing.
 * These pin the relationships, not the values.
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const src = (f: string) => readFileSync(join(root, f), "utf8");
const num = (text: string, name: string): number => {
  const m = new RegExp(`const ${name}\\s*=\\s*([\\d_]+)`).exec(text);
  if (!m) throw new Error(`${name} not found`);
  return Number(m[1]!.replace(/_/g, ""));
};

const leaseTtlMs = (() => {
  const m = /const LEASE_TTL = "(\d+) minutes?"/.exec(src("channel/session.ts"));
  if (!m) throw new Error("LEASE_TTL not found");
  return Number(m[1]) * 60_000;
})();
const heartbeat = num(src("channel/index.ts"), "HEARTBEAT_INTERVAL_MS");
const ownerStale = num(src("channel/session.ts"), "OWNER_STALE_AFTER_MS");
const stall = num(src("scripts/tmux-watchdog.ts"), "STALL_THRESHOLD_MS");
const grace = num(src("scripts/supervisor.ts"), "CHANNEL_STALE_GRACE_MS");

describe("lease timing", () => {
  test("the lease survives two missed heartbeats", () => {
    expect(leaseTtlMs).toBeGreaterThanOrEqual(3 * heartbeat);
  });
  test("a live owner is never judged abandoned between two heartbeats", () => {
    expect(ownerStale).toBeGreaterThan(heartbeat);
  });
  test("the stall alert waits for more than a missed heartbeat", () => {
    expect(stall).toBeGreaterThan(2 * heartbeat);
  });
  test("the supervisor grace is at least one heartbeat", () => {
    expect(grace).toBeGreaterThanOrEqual(heartbeat);
  });
  test("the restart cap leaves room for a burst of operator restarts", () => {
    const m = /MAX_RESTARTS_IN_WINDOW="\$\{MAX_RESTARTS_IN_WINDOW:-(\d+)\}"/.exec(src("scripts/run-cli.sh"));
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(10);
  });
});
