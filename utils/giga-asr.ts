/**
 * Resident GigaAM-v4 speech recognition (Sber), via sherpa-onnx in a child process.
 *
 * The model is loaded on the first voice message and kept for IDLE minutes after
 * the last one, then the child process is killed and its memory returned.
 * Telegram voice notes are Ogg/Opus; they are decoded to PCM here, in the caller's
 * thread, because the container has no ffmpeg.
 *
 * Every failure throws, and the caller falls through to the next provider.
 */
import { CONFIG } from "../config.ts";
import { channelLogger } from "../logger.ts";

type Pending = { resolve: (t: string) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

type Child = ReturnType<typeof Bun.spawn>;
let child: Child | null = null;
let ready: Promise<void> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function failAll(err: Error): void {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
    pending.delete(id);
  }
}

/** Kill the recognizer process and give its memory back. Safe to call at any time. */
export function unloadGigaAsr(reason = "idle"): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (!child) return;
  const c = child;
  child = null;
  ready = null;
  failAll(new Error(`GigaAM unloaded (${reason})`));
  try { c.kill(); } catch { /* already dead */ }
  channelLogger.info({ reason }, "giga-asr: model unloaded");
}

function armIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => unloadGigaAsr("idle"), CONFIG.GIGA_ASR_IDLE_MINUTES * 60_000);
  (idleTimer as { unref?: () => void }).unref?.();
}

function start(): Promise<void> {
  if (ready) return ready;
  const t0 = Date.now();
  const c = Bun.spawn(
    [process.execPath, new URL("./giga-asr-worker.ts", import.meta.url).pathname, CONFIG.GIGA_ASR_MODEL_DIR, String(CONFIG.GIGA_ASR_THREADS)],
    { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  child = c;
  ready = new Promise<void>((resolve, reject) => {
    const decoder = new TextDecoder();
    let buf = "";
    (async () => {
      const reader = (c.stdout as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let m: { type?: string; id?: number; text?: string; error?: string };
          try { m = JSON.parse(line); } catch { continue; }
          if (m.type === "ready") {
            channelLogger.info({ ms: Date.now() - t0 }, "giga-asr: model loaded");
            resolve();
          } else if (m.id !== undefined) {
            const p = pending.get(m.id);
            if (!p) continue;
            clearTimeout(p.timer);
            pending.delete(m.id);
            if (m.error) p.reject(new Error(m.error)); else p.resolve(m.text ?? "");
          }
        }
      }
    })().catch(() => {});
    c.exited.then((code) => {
      const err = new Error(`GigaAM process exited (${code})`);
      reject(err);
      if (child === c) unloadGigaAsr("process-exit");
    });
  });
  ready.catch(() => {});
  return ready;
}

/** Decode an Ogg/Opus buffer to mono Float32 PCM. */
export async function decodeOggOpus(buf: ArrayBuffer): Promise<{ samples: Float32Array; sampleRate: number }> {
  const { OggOpusDecoder } = await import("ogg-opus-decoder");
  const dec = new OggOpusDecoder();
  try {
    await dec.ready;
    const r = await dec.decodeFile(new Uint8Array(buf));
    const ch = r.channelData;
    if (!ch.length || r.samplesDecoded === 0) throw new Error("empty audio");
    if (ch.length === 1) return { samples: ch[0]!, sampleRate: r.sampleRate };
    const mono = new Float32Array(ch[0]!.length);
    for (const c of ch) for (let i = 0; i < mono.length; i++) mono[i]! += c[i]! / ch.length;
    return { samples: mono, sampleRate: r.sampleRate };
  } finally {
    dec.free();
  }
}

export function isOggOpus(fileName: string, mimeType: string): boolean {
  return /\.(ogg|oga|opus)$/i.test(fileName) || /ogg|opus/i.test(mimeType);
}

/** Recognise speech with the resident model. Throws on any failure. */
export async function transcribeResidentGiga(buf: ArrayBuffer, fileName: string, mimeType: string): Promise<string | null> {
  if (!CONFIG.GIGA_ASR_MODEL_DIR) return null;
  if (!isOggOpus(fileName, mimeType)) throw new Error(`unsupported audio for GigaAM: ${mimeType || fileName}`);
  const audio = await decodeOggOpus(buf);
  await start();
  const c = child;
  if (!c) throw new Error("GigaAM process is gone");
  // The idle countdown restarts after this message; it must not fire during it.
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const id = nextId++;
  const path = `/tmp/giga-asr-${Date.now()}-${crypto.randomUUID()}.f32`;
  await Bun.write(path, new Uint8Array(audio.samples.buffer, audio.samples.byteOffset, audio.samples.byteLength));
  const text = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("GigaAM decode timed out"));
      // A hung decode cannot be cancelled; drop the process so the next call starts clean.
      unloadGigaAsr("timeout");
    }, CONFIG.GIGA_ASR_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    const stdin = c.stdin as unknown as { write(s: string): number; flush(): void };
    stdin.write(JSON.stringify({ id, path, sampleRate: audio.sampleRate }) + "\n");
    stdin.flush();
  }).finally(() => { if (child === c) armIdle(); });
  return text.trim() || null;
}
