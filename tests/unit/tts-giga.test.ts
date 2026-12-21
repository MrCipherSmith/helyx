/**
 * GigaEdge (Sber) is the first Russian voice when GIGA_ENGINE is set, and every
 * way it can go wrong must end in Piper, not in silence.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync } from "node:fs";
import { synthesize } from "../../utils/tts.ts";
import { CONFIG } from "../../config.ts";

const realFetch = globalThis.fetch;
const realSpawn = Bun.spawn;
const realWhich = Bun.which;
const settings = CONFIG as { TTS_PROVIDER: string; GIGA_ENGINE: string; GIGA_VOICE: string; GIGA_TIMEOUT_MS: number };
const saved = { ...settings };

const RUSSIAN = "Перезапустил контейнер бота и проверил, что очередь снова разбирается без ошибок.";
const ENGLISH = "Restarted the bot container and confirmed the queue is draining again without errors.";

let calls: { argv: string[]; env?: Record<string, string | undefined> }[];

function install(engine: "ok" | "fail" | "empty" | "hang") {
  calls = [];
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.includes("chat/completions") || u.includes("openrouter") || u.includes("ollama")) {
      return Response.json({ choices: [{ message: { content: "" } }] });
    }
    return new Response("no", { status: 503 });
  }) as unknown as typeof fetch;
  (Bun as { which: unknown }).which = ((bin: string) =>
    bin === "keryx" ? "/fake/keryx" : realWhich(bin)) as unknown as typeof Bun.which;
  (Bun as { spawn: unknown }).spawn = ((argv: string[], options?: { env?: Record<string, string | undefined> }) => {
    if (argv[0] === "keryx") {
      return {
        stdout: new TextEncoder().encode('{"gate":"pass","action":"allow","findings":[]}'),
        stderr: new Uint8Array(),
        exited: Promise.resolve(0),
        kill() {},
      };
    }
    calls.push({ argv, env: options?.env });
    if (argv[0] === "/fake/engine") {
      const out = argv[argv.indexOf("--out") + 1];
      if (engine === "ok" && out) writeFileSync(out, Buffer.from([1, 2, 3, 4]));
      if (engine === "empty" && out) writeFileSync(out, Buffer.alloc(0));
      if (engine === "hang") {
        let release!: (n: number) => void;
        const exited = new Promise<number>((r) => { release = r; });
        return { exited, kill() { release(143); } };
      }
      return { exited: Promise.resolve(engine === "fail" ? 1 : 0), kill() {} };
    }
    const out = argv[argv.indexOf("--output_file") + 1];
    if (out) writeFileSync(out, Buffer.from([7, 8, 9]));
    return { exited: Promise.resolve(0) };
  }) as unknown as typeof Bun.spawn;
}

beforeEach(() => {
  settings.TTS_PROVIDER = "auto";
  settings.GIGA_ENGINE = "/fake/engine";
  settings.GIGA_VOICE = "ru-giga-m01";
  settings.GIGA_TIMEOUT_MS = 1000;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  (Bun as { spawn: unknown }).spawn = realSpawn;
  (Bun as { which: unknown }).which = realWhich;
  Object.assign(settings, saved);
});

describe("GigaEdge in the Russian chain", () => {
  test("speaks first, as ogg, with the male voice by default", async () => {
    install("ok");
    const r = await synthesize(RUSSIAN);
    expect(r?.fmt).toBe("ogg");
    expect([...(r?.buf ?? [])]).toEqual([1, 2, 3, 4]);
    const g = calls.find((c) => c.argv[0] === "/fake/engine")!;
    expect(g.argv.slice(1, 5)).toEqual(["say", "--voice", "ru-giga-m01", "--format"]);
    expect(calls.some((c) => c.argv[0] !== "/fake/engine")).toBe(false);
  });

  test("the voice is switchable and the cache dir reaches the engine", async () => {
    install("ok");
    settings.GIGA_VOICE = "ru-giga-f01";
    (CONFIG as { GIGA_CACHE_DIR: string }).GIGA_CACHE_DIR = "/fake/cache";
    await synthesize(RUSSIAN);
    const g = calls.find((c) => c.argv[0] === "/fake/engine")!;
    expect(g.argv).toContain("ru-giga-f01");
    expect(g.env?.KESHA_CACHE_DIR).toBe("/fake/cache");
    (CONFIG as { GIGA_CACHE_DIR: string }).GIGA_CACHE_DIR = "";
  });

  test.each(["fail", "empty"] as const)("engine %s falls through to Piper", async (mode) => {
    install(mode);
    const r = await synthesize(RUSSIAN);
    expect(r?.fmt).toBe("wav");
    expect(calls.some((c) => c.argv.includes("--output_file"))).toBe(true);
  });

  test("a hung engine is killed at the timeout and Piper answers", async () => {
    install("hang");
    const r = await synthesize(RUSSIAN);
    expect(r?.fmt).toBe("wav");
  });

  test("not configured: the engine is never started", async () => {
    install("ok");
    settings.GIGA_ENGINE = "";
    const r = await synthesize(RUSSIAN);
    expect(r?.fmt).toBe("wav");
    expect(calls.some((c) => c.argv[0] === "/fake/engine")).toBe(false);
  });

  test("English never goes to GigaEdge", async () => {
    install("ok");
    await synthesize(ENGLISH);
    expect(calls.some((c) => c.argv[0] === "/fake/engine")).toBe(false);
  });

  test("TTS_PROVIDER=giga behaves the same as auto for Russian", async () => {
    install("ok");
    settings.TTS_PROVIDER = "giga";
    const r = await synthesize(RUSSIAN);
    expect(r?.fmt).toBe("ogg");
  });
});
