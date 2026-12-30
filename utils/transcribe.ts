import { recordTranscription } from "./stats.ts";
import { CONFIG } from "../config.ts";
import { transcribeResidentGiga } from "./giga-asr.ts";

const GROQ_API_KEY = CONFIG.GROQ_API_KEY;
const WHISPER_URL = CONFIG.WHISPER_URL;
const TIMEOUT_MS = 60000;

/**
 * initial_prompt sent to Groq's whisper. Not an instruction — whisper uses it to
 * bias token choice, so it should be the vocabulary the operator actually says.
 * English model/project names are exactly what whisper-large-v3 mangles in
 * Russian speech ("Gemma 4E4B" -> "гема 4 и 4 by"); listing them here was
 * measured to fix those and tighten the Russian prose around them.
 */
const GROQ_INITIAL_PROMPT =
  "Helix, Keryx, Carlson, GoodAI, deprecated, Gemma, Qwen, Claude, self-RAG, " +
  "docker, compose, контейнер, сервер, память, лимит, сессия, модель, " +
  "распознавание, замена, достаточно, хватает";

export interface TranscribeContext {
  sessionId?: number | null;
  chatId?: string | null;
  audioDurationSec?: number | null;
}

/** Transcribe with GigaAM (Sber) through a local kesha-engine process. */
export async function transcribeGiga(
  audioBuffer: ArrayBuffer,
  fileName: string,
  _mimeType: string,
): Promise<string | null> {
  const engine = CONFIG.GIGA_ASR_ENGINE;
  if (!engine) return null;
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(fileName)?.[1]?.toLowerCase() ?? "ogg";
  const tmp = `/tmp/giga-asr-${Date.now()}-${crypto.randomUUID()}.${ext}`;
  await Bun.write(tmp, audioBuffer);
  try {
    const env: Record<string, string | undefined> = { ...process.env };
    if (CONFIG.GIGA_ASR_CACHE_DIR) env.KESHA_CACHE_DIR = CONFIG.GIGA_ASR_CACHE_DIR;
    // `--asr auto` is what selects GigaAM for Russian; without it the engine
    // answers with Parakeet.
    const proc = Bun.spawn([engine, "transcribe", "--asr", "auto", tmp], {
      env,
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => proc.kill(), CONFIG.GIGA_ASR_TIMEOUT_MS);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    if (code !== 0) throw new Error(`GigaAM engine exited ${code}`);
    return out.trim() || null;
  } finally {
    import("fs").then(({ unlink }) => unlink(tmp, () => {})).catch(() => {});
  }
}

/** Transcribe via Groq whisper-large-v3 API (primary) */
export async function transcribeGroq(
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string,
): Promise<string | null> {
  if (!GROQ_API_KEY) return null;

  const form = new FormData();
  form.append(
    "file",
    new Blob([audioBuffer], { type: mimeType }),
    fileName,
  );
  form.append("model", "whisper-large-v3");
  form.append("prompt", GROQ_INITIAL_PROMPT);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
    body: form,
    signal: controller.signal,
  });

  clearTimeout(timeout);

  if (!res.ok) {
    const errText = await res.text();
    console.error(`[transcribe] Groq error: ${res.status} ${errText}`);
    throw new Error(`Groq ${res.status}: ${errText}`);
  }

  const data = (await res.json()) as { text?: string };
  return data.text?.trim() || null;
}

/** Transcribe via local Whisper ASR (fallback) */
export async function transcribeLocal(
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string,
): Promise<string | null> {
  const form = new FormData();
  form.append(
    "audio_file",
    new Blob([audioBuffer], { type: mimeType }),
    fileName,
  );

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  const res = await fetch(
    `${WHISPER_URL}/asr?task=transcribe&output=json`,
    {
      method: "POST",
      body: form,
      signal: controller.signal,
    },
  );

  clearTimeout(timeout);

  if (!res.ok) {
    console.error(`[transcribe] Whisper error: ${res.status}`);
    throw new Error(`Whisper ${res.status}`);
  }

  const data = (await res.json()) as { text?: string };
  return data.text?.trim() || null;
}

/** Transcribe audio: Groq (primary) → local Whisper (fallback) */
export async function transcribe(
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string,
  ctx?: TranscribeContext,
): Promise<string | null> {
  // Resident GigaAM-v4 first (model in memory, unloaded when idle); any failure
  // falls through to the per-message engine, then Groq and Whisper.
  if (CONFIG.GIGA_ASR_MODEL_DIR) {
    const residentStart = Date.now();
    try {
      const result = await transcribeResidentGiga(audioBuffer, fileName, mimeType);
      if (result) {
        console.error(`[transcribe] GigaAM resident OK`);
        recordTranscription({
          sessionId: ctx?.sessionId,
          chatId: ctx?.chatId,
          provider: "giga",
          durationMs: Date.now() - residentStart,
          audioDurationSec: ctx?.audioDurationSec,
          status: "success",
        });
        return result;
      }
    } catch (err: any) {
      console.error(`[transcribe] GigaAM resident failed:`, err);
      recordTranscription({
        sessionId: ctx?.sessionId,
        chatId: ctx?.chatId,
        provider: "giga",
        durationMs: Date.now() - residentStart,
        audioDurationSec: ctx?.audioDurationSec,
        status: "error",
        errorMessage: err?.message ?? String(err),
      });
    }
  }

  // GigaAM through a per-message engine process when configured; any failure falls through.
  if (CONFIG.GIGA_ASR_ENGINE) {
    const gigaStart = Date.now();
    try {
      const result = await transcribeGiga(audioBuffer, fileName, mimeType);
      if (result) {
        console.error(`[transcribe] GigaAM OK`);
        recordTranscription({
          sessionId: ctx?.sessionId,
          chatId: ctx?.chatId,
          provider: "giga",
          durationMs: Date.now() - gigaStart,
          audioDurationSec: ctx?.audioDurationSec,
          status: "success",
        });
        return result;
      }
    } catch (err: any) {
      console.error(`[transcribe] GigaAM failed:`, err);
      recordTranscription({
        sessionId: ctx?.sessionId,
        chatId: ctx?.chatId,
        provider: "giga",
        durationMs: Date.now() - gigaStart,
        audioDurationSec: ctx?.audioDurationSec,
        status: "error",
        errorMessage: err?.message ?? String(err),
      });
    }
  }

  // Try Groq
  const groqStart = Date.now();
  try {
    const result = await transcribeGroq(audioBuffer, fileName, mimeType);
    if (result) {
      console.error(`[transcribe] Groq OK`);
      recordTranscription({
        sessionId: ctx?.sessionId,
        chatId: ctx?.chatId,
        provider: "groq",
        durationMs: Date.now() - groqStart,
        audioDurationSec: ctx?.audioDurationSec,
        status: "success",
      });
      return result;
    }
  } catch (err: any) {
    console.error(`[transcribe] Groq failed:`, err);
    recordTranscription({
      sessionId: ctx?.sessionId,
      chatId: ctx?.chatId,
      provider: "groq",
      durationMs: Date.now() - groqStart,
      audioDurationSec: ctx?.audioDurationSec,
      status: "error",
      errorMessage: err?.message ?? String(err),
    });
  }

  // Fallback to local Whisper
  console.error(`[transcribe] falling back to local Whisper`);
  const whisperStart = Date.now();
  try {
    const result = await transcribeLocal(audioBuffer, fileName, mimeType);
    if (result) {
      console.error(`[transcribe] local Whisper OK`);
      recordTranscription({
        sessionId: ctx?.sessionId,
        chatId: ctx?.chatId,
        provider: "whisper",
        durationMs: Date.now() - whisperStart,
        audioDurationSec: ctx?.audioDurationSec,
        status: "success",
      });
      return result;
    }
  } catch (err: any) {
    console.error(`[transcribe] local Whisper failed:`, err);
    recordTranscription({
      sessionId: ctx?.sessionId,
      chatId: ctx?.chatId,
      provider: "whisper",
      durationMs: Date.now() - whisperStart,
      audioDurationSec: ctx?.audioDurationSec,
      status: "error",
      errorMessage: err?.message ?? String(err),
    });
  }

  return null;
}
