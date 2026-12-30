/** TinyASR through its C API. Only the comparison uses it; the bot does not. */
import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { join } from "node:path";
import { readFileSync } from "node:fs";

const { ptr: P, u32: U32, u64: U64, i32: I32, f32: F32, cstring: STR, void: VOID } = FFIType;
const c = (s: string) => ptr(Buffer.from(s + "\0"));

export interface TinyAsr {
  transcribe(pcm16k: Float32Array): { text: string; lang: string };
}

export function loadTinyAsr(dir: string, threads: number, vocabulary: string): TinyAsr {
  const { symbols: L } = dlopen(join(dir, "libtinyasr.so"), {
    tinyasr_load_file: { args: [P, P, P, U64], returns: P },
    tinyasr_set_threads: { args: [P, U32], returns: VOID },
    tinyasr_file_new: { args: [P, P, U32, P, U64], returns: P },
    tinyasr_file_set_context: { args: [P, P, P, P, F32], returns: VOID },
    tinyasr_file_push: { args: [P, P, U64], returns: VOID },
    tinyasr_file_finish: { args: [P], returns: VOID },
    tinyasr_file_next: { args: [P], returns: STR },
    tinyasr_file_free: { args: [P], returns: VOID },
    tinylid_load: { args: [P, U64], returns: P },
    tinylid_detect: { args: [P, P, U64, P, P, U64, P], returns: I32 },
  });

  const err = Buffer.alloc(512);
  const reason = () => err.toString("utf8", 0, Math.max(0, err.indexOf(0)));
  const model = L.tinyasr_load_file(c(join(dir, "en-ru-uk.tzf")), c(join(dir, "silero_vad.onnx")), ptr(err), err.length);
  if (!model) throw new Error(`TinyASR did not load: ${reason()}`);
  L.tinyasr_set_threads(model, threads);
  const lidBytes = readFileSync(join(dir, "tinylid.bin"));
  const lid = L.tinylid_load(ptr(lidBytes), lidBytes.length);
  if (!lid) throw new Error("tinylid did not load");

  return {
    transcribe(pcm) {
      // The recognizer never guesses the language, and the wrong one returns an
      // empty text, so the companion model picks it first.
      const lang = Buffer.alloc(32);
      const p = new Float32Array(1);
      const heard = L.tinylid_detect(lid, ptr(pcm), pcm.length, c("ru,en"), ptr(lang), lang.length, ptr(p));
      const code = heard === 1 ? lang.toString("utf8", 0, lang.indexOf(0)) : "ru";

      const file = L.tinyasr_file_new(model, c(code), 0, ptr(err), err.length) as Pointer | null;
      if (!file) throw new Error(`TinyASR: ${reason()}`);
      try {
        if (vocabulary) L.tinyasr_file_set_context(file, c(vocabulary), null, null, 0);
        L.tinyasr_file_push(file, ptr(pcm), pcm.length);
        L.tinyasr_file_finish(file);
        const words: string[] = [];
        for (;;) {
          const piece = L.tinyasr_file_next(file);
          if (!piece || piece.toString() === "") break;
          for (const w of JSON.parse(piece.toString()) as { text: string }[]) words.push(w.text);
        }
        return { text: words.join(" ").replace(/\s+/g, " ").trim(), lang: code };
      } finally {
        L.tinyasr_file_free(file);
      }
    },
  };
}
