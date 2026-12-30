#!/usr/bin/env bun
/**
 * GigaAM against TinyASR on voice messages this installation already received.
 *
 *   GIGA_ASR_MODEL_DIR=<host path> bun scripts/compare-asr/index.ts \
 *     --tinyasr <dir from setup-tinyasr.sh> --out <dir> [--voices downloads] [--limit 30]
 *
 * Writes compare.html into --out: each recording with both transcripts, unnamed
 * and in random order, to vote on. The names appear with the totals at the end.
 * The page contains the recordings themselves. Nothing is sent anywhere, and
 * neither the bot nor its database is touched.
 */
import { parseArgs } from "node:util";
import { readdirSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeOggOpus, transcribeResidentGiga, unloadGigaAsr } from "../../utils/giga-asr.ts";
import { CONFIG } from "../../config.ts";
import { loadTinyAsr } from "./tinyasr.ts";
import { renderPage, type Clip } from "./page.ts";

const { values: opt } = parseArgs({
  options: {
    tinyasr: { type: "string" },
    out: { type: "string" },
    voices: { type: "string", default: "downloads" },
    limit: { type: "string", default: "30" },
    vocabulary: {
      type: "string",
      default: "Helyx, Keryx, Claude, Docker, GitHub, pull request, commit, Postgres, TypeScript, Gemma, Qwen, Telegram",
    },
  },
});
if (!opt.tinyasr || !opt.out) throw new Error("--tinyasr and --out are required");
if (!CONFIG.GIGA_ASR_MODEL_DIR) throw new Error("GIGA_ASR_MODEL_DIR is not set");

/** 48 kHz to 16 kHz with a short low-pass, so high frequencies do not fold back into speech. */
function to16k(x: Float32Array, rate: number): Float32Array {
  if (rate === 16000) return x;
  if (rate !== 48000) throw new Error(`unexpected sample rate ${rate}`);
  const half = 24;
  const h = Array.from({ length: 2 * half + 1 }, (_, i) => {
    const n = i - half;
    const sinc = n === 0 ? 1 / 3 : Math.sin((Math.PI * n) / 3) / (Math.PI * n);
    return sinc * (0.54 + 0.46 * Math.cos((Math.PI * n) / half));
  });
  const out = new Float32Array(Math.floor(x.length / 3));
  for (let i = 0; i < out.length; i++) {
    let s = 0;
    for (let k = -half; k <= half; k++) s += (x[i * 3 + k] ?? 0) * h[k + half]!;
    out[i] = s;
  }
  return out;
}

const files = readdirSync(opt.voices, { recursive: true, encoding: "utf8" })
  .filter((f) => /\.(ogg|oga|opus)$/i.test(f))
  .map((f) => ({ path: join(opt.voices, f), at: statSync(join(opt.voices, f)).mtimeMs }))
  .sort((a, b) => b.at - a.at)
  .slice(0, Number(opt.limit));
if (!files.length) throw new Error(`no voice messages in ${opt.voices}`);

const tiny = loadTinyAsr(opt.tinyasr, CONFIG.GIGA_ASR_THREADS, opt.vocabulary);
const clips: Clip[] = [];
let warm = false;
for (const f of files) {
  try {
    const buf = await Bun.file(f.path).arrayBuffer();
    // The first call loads the model; that is not the recognizer's speed.
    if (!warm) { await transcribeResidentGiga(buf, "voice.ogg", "audio/ogg"); warm = true; }

    let t = performance.now();
    const giga = (await transcribeResidentGiga(buf, "voice.ogg", "audio/ogg")) ?? "";
    const gigaMs = performance.now() - t;

    t = performance.now();
    const audio = await decodeOggOpus(buf);
    const { text, lang } = tiny.transcribe(to16k(audio.samples, audio.sampleRate));
    const tinyMs = performance.now() - t;

    clips.push({
      seconds: audio.samples.length / audio.sampleRate,
      audio: Buffer.from(buf).toString("base64"),
      lang,
      giga: { text: giga, ms: Math.round(gigaMs) },
      tiny: { text, ms: Math.round(tinyMs) },
      gigaFirst: Math.random() < 0.5,
    });
  } catch (err) {
    console.error(`skipped ${f.path}: ${err instanceof Error ? err.message : err}`);
  }
}
unloadGigaAsr("comparison done");
if (!clips.length) throw new Error("no recording could be read by both recognizers");

mkdirSync(opt.out, { recursive: true, mode: 0o700 });
const page = join(opt.out, "compare.html");
writeFileSync(page, renderPage(clips), { mode: 0o600 });

const sum = (f: (c: Clip) => number) => clips.reduce((a, c) => a + f(c), 0);
const audioSec = sum((c) => c.seconds);
console.log(`recordings: ${clips.length} of ${files.length}, ${audioSec.toFixed(0)} s of audio`);
console.log(`GigaAM:  ${(sum((c) => c.giga.ms) / clips.length).toFixed(0)} ms per message, empty: ${clips.filter((c) => !c.giga.text).length}`);
console.log(`TinyASR: ${(sum((c) => c.tiny.ms) / clips.length).toFixed(0)} ms per message, empty: ${clips.filter((c) => !c.tiny.text).length}`);
console.log(`page: ${page}`);
process.exit(0);
