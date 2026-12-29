/** Usage is counted per API response, not per transcript line. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getClaudeCodeUsage } from "../../utils/claude-usage.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "helyx-usage-"));
  mkdirSync(join(root, "-p-demo"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function entry(id: string | undefined, requestId: string | undefined, output: number): string {
  return JSON.stringify({
    type: "assistant",
    requestId,
    timestamp: "2026-12-29T10:00:00Z",
    message: {
      id,
      model: "claude-opus-5",
      usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: output },
    },
  });
}

const write = (name: string, lines: string[]) => writeFileSync(join(root, "-p-demo", name), lines.join("\n"));

describe("getClaudeCodeUsage", () => {
  test("one response written as three blocks is one request", async () => {
    write("a.jsonl", [entry("m1", "r1", 5), entry("m1", "r1", 5), entry("m1", "r1", 5), entry("m2", "r2", 7)]);

    const usage = await getClaudeCodeUsage(root);

    expect(usage.total_requests).toBe(2);
    expect(usage.total_input).toBe(20);
    expect(usage.total_cache_creation).toBe(200);
    expect(usage.total_cache_read).toBe(2000);
    expect(usage.total_output).toBe(12);
  });

  test("a response copied into a resumed session's file is counted once", async () => {
    write("a.jsonl", [entry("m1", "r1", 5)]);
    write("b.jsonl", [entry("m1", "r1", 5), entry("m2", "r2", 5)]);

    expect((await getClaudeCodeUsage(root)).total_requests).toBe(2);
  });

  test("the largest output wins over the placeholder", async () => {
    write("a.jsonl", [entry("m1", "r1", 1), entry("m1", "r1", 400), entry("m1", "r1", 1)]);

    expect((await getClaudeCodeUsage(root)).total_output).toBe(400);
  });

  test("entries without a message id are all kept", async () => {
    write("a.jsonl", [entry(undefined, undefined, 5), entry(undefined, undefined, 5)]);

    expect((await getClaudeCodeUsage(root)).total_requests).toBe(2);
  });
});
