/**
 * Child process that owns the GigaAM (sherpa-onnx) recognizer.
 *
 * It is a process, not a thread: terminating a worker thread did not return the
 * ~1 GB the model takes (measured: RSS unchanged 6 s after terminate), while a
 * killed process gives all of it back.
 *
 * Protocol, one JSON object per line.
 *   argv: <model dir> <threads>
 *   stdout -> {"type":"ready"} once the model is loaded
 *   stdin  <- {"id":1,"path":"/tmp/x.f32","sampleRate":48000}   (raw mono float32)
 *   stdout -> {"id":1,"text":"..."}  or  {"id":1,"error":"..."}
 */
import sherpa from "sherpa-onnx-node";
import { readFileSync, unlinkSync } from "node:fs";

const [dir, threads] = [process.argv[2]!, Number(process.argv[3] ?? 4)];

// sherpa-onnx prints its own diagnostics to stdout; keep stdout for the protocol.
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const realLog = console.log;
console.log = (...a: unknown[]) => console.error(...a);
void realLog;

const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 64 },
  modelConfig: {
    transducer: { encoder: `${dir}/encoder.onnx`, decoder: `${dir}/decoder.onnx`, joiner: `${dir}/joiner.onnx` },
    tokens: `${dir}/tokens.txt`,
    numThreads: threads,
    provider: "cpu",
    debug: 0,
    modelType: "nemo_transducer",
  },
});
send({ type: "ready" });

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line) as { id: number; path: string; sampleRate: number };
    try {
      const raw = readFileSync(req.path);
      const samples = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: req.sampleRate });
      recognizer.decode(stream);
      send({ id: req.id, text: String(recognizer.getResult(stream).text ?? "").trim() });
    } catch (err) {
      send({ id: req.id, error: err instanceof Error ? err.message : String(err) });
    } finally {
      try { unlinkSync(req.path); } catch { /* already gone */ }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
