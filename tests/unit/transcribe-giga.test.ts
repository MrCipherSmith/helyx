/** GigaAM (local engine) is first when configured; every failure ends at Groq/Whisper. */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { transcribe } from "../../utils/transcribe.ts";
import * as resident from "../../utils/giga-asr.ts";
import { CONFIG } from "../../config.ts";

const realFetch = globalThis.fetch;
const realSpawn = Bun.spawn;
const cfg = CONFIG as { GIGA_ASR_MODEL_DIR: string; GIGA_ASR_ENGINE: string; GIGA_ASR_CACHE_DIR: string; GROQ_API_KEY: string };
const saved = { ...cfg };
const audio = new Uint8Array([1, 2, 3]).buffer;
let spawned: { argv: string[]; env?: Record<string, string | undefined> }[];
let fetched: string[];

function install(engine: "ok" | "fail" | "empty" | "hang") {
  spawned = [];
  fetched = [];
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    fetched.push(u);
    return u.includes("groq.com") ? Response.json({ text: "привет из groq" }) : Response.json({ text: "привет из whisper" });
  }) as unknown as typeof fetch;
  (Bun as { spawn: unknown }).spawn = ((argv: string[], options?: { env?: Record<string, string | undefined> }) => {
    spawned.push({ argv, env: options?.env });
    const enc = new TextEncoder();
    let ctl!: ReadableStreamDefaultController;
    const stdout = new ReadableStream({
      start(c) {
        ctl = c;
        if (engine === "ok") c.enqueue(enc.encode("привет из гигаам\n"));
        if (engine !== "hang") c.close();
      },
    });
    if (engine === "hang") {
      let release!: (n: number) => void;
      const exited = new Promise<number>((r) => { release = r; });
      return { stdout, exited, kill() { ctl.close(); release(143); } };
    }
    return { stdout, exited: Promise.resolve(engine === "fail" ? 1 : 0), kill() {} };
  }) as unknown as typeof Bun.spawn;
}

beforeEach(() => {
  cfg.GIGA_ASR_ENGINE = "/fake/engine";
  cfg.GIGA_ASR_CACHE_DIR = "/fake/cache";
  cfg.GROQ_API_KEY = "k";
});
afterEach(() => {
  globalThis.fetch = realFetch;
  (Bun as { spawn: unknown }).spawn = realSpawn;
  Object.assign(cfg, saved);
});

describe("transcribe with GigaAM", () => {
  test("GigaAM answers first, asked for --asr auto, and nothing remote is called", async () => {
    install("ok");
    expect(await transcribe(audio, "voice.ogg", "audio/ogg")).toBe("привет из гигаам");
    expect(spawned[0]!.argv.slice(0, 4)).toEqual(["/fake/engine", "transcribe", "--asr", "auto"]);
    expect(spawned[0]!.env?.KESHA_CACHE_DIR).toBe("/fake/cache");
    expect(fetched).toEqual([]);
  });

  test.each(["fail", "empty"] as const)("engine %s falls through to Groq", async (mode) => {
    install(mode);
    expect(await transcribe(audio, "voice.ogg", "audio/ogg")).toBe("привет из groq");
  });

  test("a hung engine is killed at the timeout and Groq answers", async () => {
    install("hang");
    (CONFIG as { GIGA_ASR_TIMEOUT_MS: number }).GIGA_ASR_TIMEOUT_MS = 300;
    expect(await transcribe(audio, "voice.ogg", "audio/ogg")).toBe("привет из groq");
    (CONFIG as { GIGA_ASR_TIMEOUT_MS: number }).GIGA_ASR_TIMEOUT_MS = 60000;
  });

  test("not configured: the engine is never started", async () => {
    install("ok");
    cfg.GIGA_ASR_ENGINE = "";
    await transcribe(audio, "voice.ogg", "audio/ogg");
    expect(spawned.length).toBe(0);
  });
});

describe("transcribe with the resident GigaAM model", () => {
  test("isOggOpus recognises Telegram voice notes by name or mime", () => {
    expect(resident.isOggOpus("voice.ogg", "")).toBe(true);
    expect(resident.isOggOpus("x", "audio/ogg")).toBe(true);
    expect(resident.isOggOpus("song.mp3", "audio/mpeg")).toBe(false);
  });

  test("an unsupported format throws so the chain moves on", async () => {
    cfg.GIGA_ASR_MODEL_DIR = "/fake/model";
    await expect(resident.transcribeResidentGiga(audio, "song.mp3", "audio/mpeg")).rejects.toThrow(/unsupported/);
  });

  test("not configured: returns null without touching anything", async () => {
    cfg.GIGA_ASR_MODEL_DIR = "";
    expect(await resident.transcribeResidentGiga(audio, "voice.ogg", "audio/ogg")).toBeNull();
  });

  test("a resident failure falls through to Groq", async () => {
    install("fail");
    cfg.GIGA_ASR_MODEL_DIR = "/fake/model";
    cfg.GIGA_ASR_ENGINE = "";
    // three bytes are not an Ogg stream, so the decoder throws before any process starts
    expect(await transcribe(audio, "voice.ogg", "audio/ogg")).toBe("привет из groq");
    expect(spawned.length).toBe(0);
  });
});
