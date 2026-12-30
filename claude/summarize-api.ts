/**
 * A separate, optional OpenAI-compatible API for background text: summaries,
 * extracted facts and memory reconciliation (SUMMARIZE_API_*).
 *
 * Session messages leave the machine here, so both directions go through the
 * external-boundary scan, under the same policy as the auxiliary LLM. A scan
 * that finds a secret or cannot run means nothing is sent.
 *
 * Kept out of claude/client.ts because memory/long-term.ts needs it too, and
 * the channel subprocess imports that file: client.ts prints to stdout on
 * import, and the channel's stdout is its MCP transport.
 */

import { CONFIG } from "../config.ts";
import { logger } from "../logger.ts";
import { guardInbound, guardOutbound } from "../utils/external-boundary-scan.ts";
import { stripReasoning } from "../utils/llm-output.ts";
import { recordApiRequest } from "../utils/stats.ts";

export type SummarizeApiResult =
  /** Not configured. */
  | { kind: "off" }
  | { kind: "ok"; text: string }
  /** The scan refused to let the text out. It must not go to another remote provider either. */
  | { kind: "withheld"; reason: string }
  | { kind: "failed"; reason: string };

/** No retries: every caller has a fallback, and waiting out a rate limit is slower than using it. */
export const SUMMARIZE_API_TIMEOUT_MS = 30_000;

export function summarizeApiConfigured(): boolean {
  return Boolean(CONFIG.SUMMARIZE_API_KEY && CONFIG.SUMMARIZE_API_MODEL);
}

export async function askSummarizeApi(
  system: string,
  prompt: string,
  opts: { operation: string; timeoutMs?: number; maxTokens?: number },
): Promise<SummarizeApiResult> {
  if (!summarizeApiConfigured()) return { kind: "off" };

  const outbound = await guardOutbound(prompt, "E3-aux-llm");
  if (!outbound.cross) return { kind: "withheld", reason: outbound.reason ?? "blocked" };

  const start = Date.now();
  const record = (status: "success" | "error", extra: { inputTokens?: number; outputTokens?: number; errorMessage?: string } = {}) =>
    void recordApiRequest({
      provider: "summarize-api",
      model: CONFIG.SUMMARIZE_API_MODEL,
      operation: opts.operation,
      durationMs: Date.now() - start,
      status,
      totalTokens: extra.inputTokens && extra.outputTokens ? extra.inputTokens + extra.outputTokens : null,
      ...extra,
    });

  let text: string;
  try {
    const res = await fetch(`${CONFIG.SUMMARIZE_API_BASE_URL.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${CONFIG.SUMMARIZE_API_KEY}`,
      },
      body: JSON.stringify({
        model: CONFIG.SUMMARIZE_API_MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        stream: false,
        temperature: 0.2,
        ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? SUMMARIZE_API_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      error?: { message?: string };
    };
    // OpenRouter reports some upstream failures inside a 200.
    if (data.error) throw new Error(data.error.message ?? "error in response body");
    text = stripReasoning(data.choices?.[0]?.message?.content ?? "");
    if (!text) throw new Error("empty response");
    record("success", { inputTokens: data.usage?.prompt_tokens, outputTokens: data.usage?.completion_tokens });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn({ reason, operation: opts.operation }, "summarize-api: request failed, using the fallback");
    record("error", { errorMessage: reason });
    return { kind: "failed", reason };
  }

  // The answer is stored in memory and handed to later sessions.
  const inbound = await guardInbound(text, "E3-aux-llm");
  if (!inbound.accept || inbound.text === null) {
    return { kind: "failed", reason: inbound.reason ?? "response withheld" };
  }
  return { kind: "ok", text: inbound.text };
}
