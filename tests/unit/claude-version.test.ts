import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  forgetClaudeVersion, newVersionMessage, noteClaudeVersion, parseClaudeVersion, rollbackCommand, useStableChannel,
} from "../../utils/claude-version.ts";

const ROOT = join(import.meta.dir, "../..");
let home: string;
let dir: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "helyx-version-"));
  dir = join(home, ".claude", "helyx-claude-versions");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("reads the version, and refuses anything else as a file name", () => {
  expect(parseClaudeVersion("2.1.352 (Claude Code)\n")).toBe("2.1.352");
  expect(parseClaudeVersion("3.0.0-beta.1 (Claude Code)")).toBe("3.0.0-beta.1");
  for (const bad of ["", "error: no", "../../x", "2.1.352/../x"]) expect(parseClaudeVersion(bad)).toBeNull();
});

describe("noteClaudeVersion", () => {
  test("baseline, then known, then new once", () => {
    expect(noteClaudeVersion(dir, "2.1.1")).toEqual({ status: "baseline" });
    expect(noteClaudeVersion(dir, "2.1.1")).toEqual({ status: "known" });
    expect(noteClaudeVersion(dir, "2.1.2")).toEqual({ status: "new", previous: "2.1.1" });
    expect(noteClaudeVersion(dir, "2.1.2")).toEqual({ status: "known" });
  });

  test("previous is the version last started, not the highest one", () => {
    noteClaudeVersion(dir, "2.1.1");
    noteClaudeVersion(dir, "2.1.9");
    utimesSync(join(dir, "2.1.1"), 1, 1);
    utimesSync(join(dir, "2.1.9"), 2, 2);
    noteClaudeVersion(dir, "2.1.1"); // rolled back
    expect(noteClaudeVersion(dir, "2.1.10")).toEqual({ status: "new", previous: "2.1.1" });
  });

  test("a forgotten version is reported again", () => {
    noteClaudeVersion(dir, "2.1.1");
    noteClaudeVersion(dir, "2.1.2");
    forgetClaudeVersion(dir, "2.1.2");
    expect(noteClaudeVersion(dir, "2.1.2")).toEqual({ status: "new", previous: "2.1.1" });
  });
});

test("the message names both versions and the way back for this installation", () => {
  const text = newVersionMessage("2.1.2", "2.1.1", "/home/u/.local/share/claude/versions/2.1.2");
  expect(text).toContain("2.1.1 → 2.1.2");
  expect(text).toContain("claude install 2.1.1");
  expect(rollbackCommand("2.1.1", "/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"))
    .toBe("npm install -g @anthropic-ai/claude-code@2.1.1");
});

describe("useStableChannel", () => {
  test("sets the channel and pins the installed version, keeping other settings", () => {
    const settings: Record<string, unknown> = { model: "opus" };
    expect(useStableChannel(settings, "2.1.5")).toBe(true);
    expect(settings).toEqual({ model: "opus", autoUpdatesChannel: "stable", minimumVersion: "2.1.5" });
  });

  test("keeps an existing minimum and an existing choice of channel", () => {
    const pinned: Record<string, unknown> = { minimumVersion: "2.0.0" };
    useStableChannel(pinned, "2.1.5");
    expect(pinned.minimumVersion).toBe("2.0.0");

    const latest = { autoUpdatesChannel: "latest" };
    expect(useStableChannel(latest, "2.1.5")).toBe(false);
    expect(latest).toEqual({ autoUpdatesChannel: "latest" });
  });
});

/** The real script, with a stub `claude` and Telegram replaced by a file or a failure. */
describe("check-claude-version.ts", () => {
  function setup(telegram: "ok" | "down") {
    const bin = join(home, "bin");
    const sent = join(home, "sent");
    const preload = join(home, "telegram.ts");
    mkdirSync(bin, { recursive: true });
    writeFileSync(preload, telegram === "ok"
      ? `import { appendFileSync } from "node:fs";
         globalThis.fetch = (async (_url, init) => { appendFileSync(${JSON.stringify(sent)}, init.body + "\\n"); return new Response("{}"); }) as typeof fetch;`
      : `globalThis.fetch = (async (url) => { throw new Error("cannot reach " + url); }) as unknown as typeof fetch;`);
    const install = (version: string) => {
      writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "${version} (Claude Code)"\n`);
      chmodSync(join(bin, "claude"), 0o755);
    };
    const start = async () => {
      const proc = Bun.spawn([process.execPath, "--preload", preload, "scripts/check-claude-version.ts"], {
        cwd: ROOT, stdout: "pipe", stderr: "pipe",
        env: {
          HOME: home, PATH: `${bin}:/usr/bin:/bin`,
          TELEGRAM_BOT_TOKEN: "secret-token", SUPERVISOR_CHAT_ID: "-100", SUPERVISOR_TOPIC_ID: "7",
        },
      });
      const output = await new Response(proc.stdout).text() + await new Response(proc.stderr).text();
      return { code: await proc.exited, output };
    };
    const messages = () => existsSync(sent) ? readFileSync(sent, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
    return { install, start, messages };
  }

  test("sessions starting together send one message between them", async () => {
    const { install, start, messages } = setup("ok");
    install("2.1.1");
    await start();
    expect(messages()).toEqual([]);
    install("2.1.2");
    await Promise.all(Array.from({ length: 6 }, () => start()));
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toMatchObject({ chat_id: "-100", message_thread_id: 7 });
    expect(messages()[0].text).toContain("2.1.1 → 2.1.2");
  });

  test("an unsent message is tried again, and the bot token stays out of the log", async () => {
    const down = setup("down");
    down.install("2.1.1");
    await down.start();
    down.install("2.1.2");
    const failed = await down.start();
    expect(failed.code).toBe(0);
    expect(failed.output).toContain("failed");
    expect(failed.output).not.toContain("secret-token");

    const up = setup("ok");
    await up.start();
    expect(up.messages()).toHaveLength(1);
  });
});
