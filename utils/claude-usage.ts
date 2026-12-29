/**
 * Parse Claude Code session JSONL files to extract accurate Anthropic API usage.
 *
 * Files live at: HOST_CLAUDE_CONFIG/projects/<slug>/<session-id>.jsonl
 * Each assistant message entry contains: model, usage.input_tokens,
 * usage.cache_creation_input_tokens, usage.cache_read_input_tokens, usage.output_tokens
 *
 * One API response is written as several entries, one per content block, and
 * each repeats the whole response's usage under the same message id. Resuming a
 * session can copy entries into a second file. So usage is counted per response,
 * not per line. https://code.claude.com/docs/en/agent-sdk/cost-tracking
 *
 * `output_tokens` can be a placeholder taken when the response began, so the
 * output figures, and the cost built on them, are a lower bound.
 */

import { readdir } from "fs/promises";
import { join } from "path";

export interface ClaudeModelUsage {
  model: string;
  requests: number;
  input_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  /** Null when `model` has no entry in ANTHROPIC_PRICES — cost is unknown, not zero. */
  cost_usd: number | null;
}

export interface ClaudeCodeUsageSummary {
  byModel: ClaudeModelUsage[];
  total_requests: number;
  total_input: number;
  total_cache_creation: number;
  total_cache_read: number;
  total_output: number;
  total_cost_usd: number;
  scanned_files: number;
}

// Prices per million tokens [input, cacheWrite (5m), cacheRead, output].
// cacheWrite/cacheRead follow Anthropic's documented ratios of the input
// price (1.25x write, 0.1x read) unless a model publishes its own.
// Keep this in sync with utils/context-usage.ts's WINDOWS table whenever a
// new model id shows up there.
const ANTHROPIC_PRICES: Record<string, [number, number, number, number]> = {
  "claude-fable-5":         [10.0, 12.5,  1.0,  50.0],
  "claude-mythos-5":        [10.0, 12.5,  1.0,  50.0],
  "claude-opus-5":          [5.0,  6.25,  0.50, 25.0],
  "claude-opus-4-8":        [5.0,  6.25,  0.50, 25.0],
  "claude-opus-4-7":        [5.0,  6.25,  0.50, 25.0],
  "claude-opus-4-6":        [5.0,  6.25,  0.50, 25.0],
  "claude-opus-4-5":        [15.0, 18.75, 1.50, 75.0],
  "claude-sonnet-5":        [3.0,  3.75,  0.30, 15.0],
  "claude-sonnet-4-6":      [3.0,  3.75,  0.30, 15.0],
  "claude-sonnet-4-5":      [3.0,  3.75,  0.30, 15.0],
  "claude-sonnet-4-20250514": [3.0, 3.75,  0.30, 15.0],
  "claude-haiku-4-5":       [1.0,  1.25,  0.10, 5.0],
  "claude-haiku-4-5-20251001": [1.0, 1.25, 0.10, 5.0],
};

// Warn at most once per unrecognized model id per process, instead of once
// per usage entry — a busy session can otherwise flood the log.
const warnedUnknownModels = new Set<string>();

// Returns null (cost unknown) for a model id with no pricing entry, rather
// than silently defaulting to another model's rate — a wrong-but-plausible
// number is worse than an explicit "we don't know" for a cost report.
function calcCost(model: string, inp: number, cacheCreate: number, cacheRead: number, out: number): number | null {
  const prices = ANTHROPIC_PRICES[model];
  if (!prices) {
    if (!warnedUnknownModels.has(model)) {
      warnedUnknownModels.add(model);
      console.warn(
        `[claude-usage] no pricing entry for model "${model}" — reporting cost as unknown instead of defaulting to another model's rate`,
      );
    }
    return null;
  }
  return (
    (inp / 1_000_000) * prices[0] +
    (cacheCreate / 1_000_000) * prices[1] +
    (cacheRead / 1_000_000) * prices[2] +
    (out / 1_000_000) * prices[3]
  );
}

/** What one API response used, however many entries repeat it. */
interface ResponseUsage {
  model: string;
  inp: number;
  cacheCreate: number;
  cacheRead: number;
  out: number;
}

/**
 * Aggregate Claude Code usage from all JSONL session files under projectsDir.
 * @param projectsDir  HOST_CLAUDE_CONFIG/projects/
 * @param cutoffMs     Only include entries with ts >= cutoffMs (0 = all time)
 */
export async function getClaudeCodeUsage(
  projectsDir: string,
  cutoffMs = 0,
): Promise<ClaudeCodeUsageSummary> {
  const modelMap = new Map<string, Omit<ClaudeModelUsage, "model" | "cost_usd">>();
  const responses = new Map<string, ResponseUsage>();
  let scannedFiles = 0;

  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch {
    return { byModel: [], total_requests: 0, total_input: 0, total_cache_creation: 0, total_cache_read: 0, total_output: 0, total_cost_usd: 0, scanned_files: 0 };
  }

  for (const slug of projectDirs) {
    const projectPath = join(projectsDir, slug);
    let files: string[];
    try {
      files = (await readdir(projectPath)).filter((f) => f.endsWith(".jsonl"));
    } catch { continue; }

    for (const fname of files) {
      const filePath = join(projectPath, fname);
      scannedFiles++;

      try {
        const text = await Bun.file(filePath).text();
        for (const line of text.split("\n")) {
          if (!line.trim() || !line.includes('"assistant"')) continue;
          let entry: any;
          try { entry = JSON.parse(line); } catch { continue; }

          if (entry.type !== "assistant") continue;
          // An entry with no (or unparseable) timestamp has no way to prove
          // it falls inside a requested window, and must not default to
          // being counted in it — 0/NaN previously bypassed the `ts > 0`
          // guard entirely and such entries were always included regardless
          // of cutoffMs. Only entries with a genuine parsed timestamp can
          // pass a windowed (cutoffMs > 0) query now.
          const parsedTs = entry.timestamp ? new Date(entry.timestamp).getTime() : NaN;
          const ts = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0;
          if (cutoffMs > 0 && (ts <= 0 || ts < cutoffMs)) continue;

          // Usage and model are nested under entry.message
          const msg = entry.message ?? entry;
          const model: string = msg.model ?? entry.model ?? "unknown";
          const usage = msg.usage ?? entry.usage;
          if (!usage) continue;

          const inp = Number(usage.input_tokens ?? 0);
          const cacheCreate = Number(usage.cache_creation_input_tokens ?? 0);
          const cacheRead = Number(usage.cache_read_input_tokens ?? 0);
          const out = Number(usage.output_tokens ?? 0);
          if (inp + out === 0) continue;

          // An entry without a message id cannot be matched to another one, so
          // it stands for itself.
          const key = msg.id ? `${msg.id}:${entry.requestId ?? ""}` : `line:${responses.size}`;
          const seen = responses.get(key);
          if (!seen) {
            responses.set(key, { model, inp, cacheCreate, cacheRead, out });
          } else {
            // The copies are meant to be identical; where they differ, the
            // smaller figure is the placeholder.
            seen.inp = Math.max(seen.inp, inp);
            seen.cacheCreate = Math.max(seen.cacheCreate, cacheCreate);
            seen.cacheRead = Math.max(seen.cacheRead, cacheRead);
            seen.out = Math.max(seen.out, out);
          }
        }
      } catch { continue; }
    }
  }

  for (const { model, inp, cacheCreate, cacheRead, out } of responses.values()) {
    if (!modelMap.has(model)) {
      modelMap.set(model, { requests: 0, input_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, output_tokens: 0 });
    }
    const m = modelMap.get(model)!;
    m.requests++;
    m.input_tokens += inp;
    m.cache_creation_tokens += cacheCreate;
    m.cache_read_tokens += cacheRead;
    m.output_tokens += out;
  }

  const byModel: ClaudeModelUsage[] = [];
  let totalReq = 0, totalIn = 0, totalCC = 0, totalCR = 0, totalOut = 0, totalCost = 0;

  for (const [model, m] of modelMap) {
    const cost = calcCost(model, m.input_tokens, m.cache_creation_tokens, m.cache_read_tokens, m.output_tokens);
    byModel.push({ model, ...m, cost_usd: cost });
    totalReq += m.requests;
    totalIn += m.input_tokens;
    totalCC += m.cache_creation_tokens;
    totalCR += m.cache_read_tokens;
    totalOut += m.output_tokens;
    // Unknown-cost models are excluded from the total rather than treated as
    // $0 — otherwise the total silently understates true spend without any
    // indication that part of it is missing.
    if (cost !== null) totalCost += cost;
  }

  byModel.sort((a, b) => b.requests - a.requests);

  return {
    byModel,
    total_requests: totalReq,
    total_input: totalIn,
    total_cache_creation: totalCC,
    total_cache_read: totalCR,
    total_output: totalOut,
    total_cost_usd: totalCost,
    scanned_files: scannedFiles,
  };
}
