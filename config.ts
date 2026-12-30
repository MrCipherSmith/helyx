import { z } from "zod";
import { ollamaProxyEnabled, ollamaProxyPort } from "./utils/ollama-proxy-settings.ts";
import { contextThreshold } from "./utils/context-usage.ts";

const EnvSchema = z.object({
  // Telegram
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN is required"),
  ALLOWED_USERS: z
    .string()
    .default("")
    .transform((s) => s.split(",").map(Number).filter(Boolean)),

  // Claude (Anthropic)
  ANTHROPIC_API_KEY: z.string().default(""),
  CLAUDE_MODEL: z.string().default("claude-sonnet-4-20250514"),
  MAX_TOKENS: z.coerce.number().int().positive().default(8192),

  // Google AI
  GOOGLE_AI_API_KEY: z.string().default(""),
  GOOGLE_AI_MODEL: z.string().default("gemma-4-31b-it"),

  // OpenRouter / OpenAI-compatible
  OPENROUTER_API_KEY: z.string().default(""),
  OPENAI_API_KEY: z.string().default(""),
  OPENROUTER_MODEL: z.string().default(""),
  OPENAI_MODEL: z.string().default(""),
  OPENROUTER_BASE_URL: z.string().default(""),
  OPENAI_BASE_URL: z.string().default(""),

  // Ollama
  OLLAMA_URL: z.string().default("http://localhost:11434"),
  OLLAMA_CHAT_MODEL: z.string().default("geekom-model-1"),

  // Ollama → Claude Code proxy (scripts/ollama-proxy.ts).
  //
  // Off by default, and that is the point. `helyx up` starts the host daemons on
  // every host; a translating proxy that nobody has bound a project to is a new
  // listener, a new health row and a new thing that can be reported down, in
  // exchange for nothing. The previous attempt at this feature broke the machine
  // by making a local experiment global — this flag is the smaller version of
  // the same mistake, refused.
  OLLAMA_PROXY_ENABLED: z.string().default("").transform(ollamaProxyEnabled),
  OLLAMA_PROXY_PORT: z.string().default("").transform(ollamaProxyPort),
  // Empty means OLLAMA_CHAT_MODEL — one model to configure, not two.
  OLLAMA_PROXY_MODEL: z.string().default(""),
  SUMMARIZE_MODEL: z.string().default(""), // if set, use local Ollama model for summarization
  // Remote API for summaries and memory work, tried before SUMMARIZE_MODEL.
  // Off until both the key and the model are set.
  SUMMARIZE_API_KEY: z.string().default(""),
  SUMMARIZE_API_MODEL: z.string().default(""),
  SUMMARIZE_API_BASE_URL: z.string().default(""),
  // Fraction of the context window at which a session is summarized before
  // Claude Code folds it. Not 0.98: summarizing needs room, and Claude Code
  // compacts ahead of the hard limit, so a threshold above that never fires.
  // Clamped, not validated: an out-of-range value is an operator typo, and
  // exiting the process over one is a worse outcome than using the nearest
  // sane number. See contextThreshold() — the supervisor reads it too.
  CONTEXT_SUMMARY_THRESHOLD: z.string().default("").transform(contextThreshold),
  EMBEDDING_MODEL: z.string().default("nomic-embed-text"),

  // PostgreSQL
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  // Telegram transport
  TELEGRAM_TRANSPORT: z.enum(["polling", "webhook"]).default("polling"),
  TELEGRAM_WEBHOOK_URL: z.string().default(""),
  TELEGRAM_WEBHOOK_SECRET: z.string().default(""),
  TELEGRAM_WEBHOOK_PATH: z.string().default("/telegram/webhook"),

  // Server
  PORT: z.coerce.number().int().min(1).max(65535).default(3847),
  SHORT_TERM_WINDOW: z.coerce.number().int().positive().default(20),
  IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),
  ARCHIVE_TTL_DAYS: z.coerce.number().int().positive().default(30),

  // Smart memory reconciliation
  MEMORY_SIMILARITY_THRESHOLD: z.coerce.number().min(0).max(1).default(0.35),
  MEMORY_RECONCILE_TOP_K: z.coerce.number().int().positive().default(5),

  // Per-type memory TTL (days). Set to 0 to disable TTL for a type.
  MEMORY_TTL_FACT_DAYS: z.coerce.number().int().min(0).default(90),
  MEMORY_TTL_SUMMARY_DAYS: z.coerce.number().int().min(0).default(60),
  MEMORY_TTL_DECISION_DAYS: z.coerce.number().int().min(0).default(180),
  MEMORY_TTL_NOTE_DAYS: z.coerce.number().int().min(0).default(30),
  MEMORY_TTL_PROJECT_CONTEXT_DAYS: z.coerce.number().int().min(0).default(180),
  // Fourteen days, the shortest of the six, because a `transcript` row is the
  // only one that carries raw transcript rather than a sentence about it — up to
  // the 2 MB `DROPPED_SPAN_BUDGET_BYTES` allows, once per fold, and a long
  // session folds every couple of hours. Without an entry here `memoryTTL` in
  // `cleanup/jobs.ts` iterates the types it knows and simply never sees this
  // one, so the rows would accumulate for the life of the database.
  MEMORY_TTL_TRANSCRIPT_DAYS: z.coerce.number().int().min(0).default(14),

  // Voice transcription
  GROQ_API_KEY: z.string().default(""),
  WHISPER_URL: z.string().default("http://localhost:9000"),

  // TTS provider selection
  // "auto"   — Piper → Yandex (Russian), Piper (English)
  // "piper"  — local Piper only
  // "yandex" — Yandex SpeechKit only
  // "kokoro" — local Kokoro only
  // "openai" — OpenAI TTS only
  // "groq"   — Groq Orpheus only (English)
  // "giga"   — GigaEdge (Sber) Russian voice first, then the auto chain
  // "none"   — TTS disabled
  // kokoro, openai and groq are on their way out: they work only when named
  // here, "auto" never reaches them and the setup wizard does not offer them.
  TTS_PROVIDER: z.enum(["auto", "piper", "yandex", "kokoro", "openai", "groq", "giga", "none"]).default("auto"),

  // Rewrite a reply with a remote LLM before it is spoken. Off by default: it
  // sends the text of every spoken reply to Groq or OpenRouter.
  TTS_LLM_NORMALIZE: z
    .string()
    .default("false")
    .transform((s) => s === "true"),

  // Yandex SpeechKit TTS
  YANDEX_API_KEY: z.string().default(""),
  YANDEX_FOLDER_ID: z.string().default(""),
  YANDEX_VOICE: z.string().default("alena"),
  YANDEX_LANG: z.string().default("ru-RU"),

  // GigaEdge (Sber) Russian TTS through a local kesha-engine binary.
  // Off while GIGA_ENGINE is empty; with it set, "auto" tries it before Piper for
  // Russian and any failure falls through to Piper/Yandex as before.
  GIGA_ENGINE: z.string().default(""),
  GIGA_CACHE_DIR: z.string().default(""),
  // ru-giga-m01 (male, default) or ru-giga-f01 (female)
  GIGA_VOICE: z.enum(["ru-giga-m01", "ru-giga-f01"]).default("ru-giga-m01"),
  GIGA_TIMEOUT_MS: z.coerce.number().int().min(1000).default(20000),
  // Resident GigaAM-v4 (sherpa-onnx): directory with encoder/decoder/joiner/tokens.
  // Loaded on the first voice message, unloaded after GIGA_ASR_IDLE_MINUTES idle.
  GIGA_ASR_MODEL_DIR: z.string().default(""),
  GIGA_ASR_IDLE_MINUTES: z.coerce.number().min(1).default(15),
  GIGA_ASR_THREADS: z.coerce.number().int().min(1).max(16).default(4),
  // Fallback: GigaAM through a kesha-engine process run per message (the container
  // sees the host's engine under /host-projects). Empty GIGA_ASR_ENGINE = off.
  GIGA_ASR_ENGINE: z.string().default(""),
  GIGA_ASR_CACHE_DIR: z.string().default(""),
  GIGA_ASR_TIMEOUT_MS: z.coerce.number().int().min(1000).default(60000),

  // Kokoro local TTS
  KOKORO_DTYPE: z.enum(["q4", "q8", "fp16", "fp32"]).default("q8"),
  KOKORO_VOICE: z.string().default("af_bella"),

  // GitHub
  GITHUB_TOKEN: z.string().default(""),
  GITHUB_USERNAME: z.string().default(""),

  // Security / paths
  JWT_SECRET: z.string().optional(),
  SECURE_COOKIES: z.string().optional(),
  LOGS_DIR: z.string().default("logs"),
  DOWNLOADS_DIR: z.string().default("/app/downloads"),
  HOST_DOWNLOADS_DIR: z.string().optional(),
  HOST_CLAUDE_CONFIG: z.string().default("/host-claude-config"),
  HOST_PROJECTS_DIR: z.string().optional(),
  KNOWLEDGE_BASE: z.string().optional(),
  KNOWLEDGE_BASE_PATH: z.string().optional(),
  GOODAI_BASE_PATH: z.string().optional(),

  // Access control (for security-defaults PRD)
  ALLOW_ALL_USERS: z
    .string()
    .default("false")
    .transform((s) => s === "true"),

  // Supervisor — session health watchdog alerts
  // Set SUPERVISOR_CHAT_ID + SUPERVISOR_TOPIC_ID to receive alerts in a dedicated topic.
  // Leave empty to disable Telegram notifications (supervisor still monitors and logs).
  SUPERVISOR_CHAT_ID: z.string().default(""),
  SUPERVISOR_TOPIC_ID: z.coerce.number().int().default(0),

  // Deployment profile — recorded by the setup wizard for diagnostics/upgrades.
  HELYX_PROFILE: z.enum(["minimal", "local", "full"]).default("minimal"),

  // Dashboard gate. The default is deliberately asymmetric: an .env written
  // before this flag existed has no ENABLE_DASHBOARD, and must keep its
  // dashboard. Only a fresh install writes ENABLE_DASHBOARD=false explicitly.
  // So "absent" and "false" mean different things and must not be collapsed.
  ENABLE_DASHBOARD: z
    .string()
    .default("true")
    .transform((s) => s !== "false"),

  // The desktop dashboard's pages at `/`, hidden by default. The Mini App at
  // /webapp/ and the API are governed by ENABLE_DASHBOARD alone, so this saves
  // upkeep and is not a security control.
  ENABLE_DESKTOP_DASHBOARD: z
    .string()
    .default("false")
    .transform((s) => s === "true"),

  // External boundary scan (adoption area A1). Master switch and per-scan
  // wall-clock budget for `keryx security check-output` on the five crossings to
  // services the operator does not control. The operator channel is never
  // scanned and cannot be enabled here. Default on: fail-closed on a crossing
  // costs a locally synthesised voice or a skipped reviewer, never a reply — so
  // there is no message the operator loses by leaving this on.
  EXTERNAL_BOUNDARY_SCAN_ENABLED: z
    .string()
    .default("true")
    .transform((s) => s !== "false"),
  EXTERNAL_BOUNDARY_SCAN_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
});

const result = EnvSchema.safeParse(process.env);
if (!result.success) {
  console.error("[config] Invalid environment configuration:");
  for (const issue of result.error.issues) {
    console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

const env = result.data;

// Security: fail-fast if no access control is configured
if (!env.ALLOW_ALL_USERS && env.ALLOWED_USERS.length === 0 && process.env.NODE_ENV !== "test") {
  console.error("[config] FATAL: Neither ALLOWED_USERS nor ALLOW_ALL_USERS=true is set.");
  console.error("[config] Set ALLOWED_USERS=<telegram_user_id> or ALLOW_ALL_USERS=true (dev only).");
  process.exit(1);
}

export const CONFIG = {
  // Deployment
  HELYX_PROFILE: env.HELYX_PROFILE,
  ENABLE_DASHBOARD: env.ENABLE_DASHBOARD,
  ENABLE_DESKTOP_DASHBOARD: env.ENABLE_DESKTOP_DASHBOARD,

  // External boundary scan (A1)
  EXTERNAL_BOUNDARY_SCAN_ENABLED: env.EXTERNAL_BOUNDARY_SCAN_ENABLED,
  EXTERNAL_BOUNDARY_SCAN_TIMEOUT_MS: env.EXTERNAL_BOUNDARY_SCAN_TIMEOUT_MS,

  // Telegram
  TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
  ALLOWED_USERS: env.ALLOWED_USERS,

  // Claude (Anthropic)
  ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
  CLAUDE_MODEL: env.CLAUDE_MODEL,
  MAX_TOKENS: env.MAX_TOKENS,

  // Google AI
  GOOGLE_AI_API_KEY: env.GOOGLE_AI_API_KEY,
  GOOGLE_AI_MODEL: env.GOOGLE_AI_MODEL,

  // OpenRouter / OpenAI-compatible (preserve alias behavior)
  OPENROUTER_API_KEY: env.OPENROUTER_API_KEY || env.OPENAI_API_KEY,
  OPENROUTER_MODEL: env.OPENROUTER_MODEL || env.OPENAI_MODEL || "qwen/qwen3-235b-a22b:free",
  OPENROUTER_BASE_URL: env.OPENROUTER_BASE_URL || env.OPENAI_BASE_URL || "https://openrouter.ai/api/v1",

  // Ollama
  OLLAMA_URL: env.OLLAMA_URL,
  OLLAMA_CHAT_MODEL: env.OLLAMA_CHAT_MODEL,
  OLLAMA_PROXY_ENABLED: env.OLLAMA_PROXY_ENABLED,
  OLLAMA_PROXY_PORT: env.OLLAMA_PROXY_PORT,
  OLLAMA_PROXY_MODEL: env.OLLAMA_PROXY_MODEL,
  SUMMARIZE_MODEL: env.SUMMARIZE_MODEL,
  SUMMARIZE_API_KEY: env.SUMMARIZE_API_KEY,
  SUMMARIZE_API_MODEL: env.SUMMARIZE_API_MODEL,
  SUMMARIZE_API_BASE_URL: env.SUMMARIZE_API_BASE_URL || "https://openrouter.ai/api/v1",
  CONTEXT_SUMMARY_THRESHOLD: env.CONTEXT_SUMMARY_THRESHOLD,
  EMBEDDING_MODEL: env.EMBEDDING_MODEL,
  VECTOR_DIMENSIONS: 768 as const,

  // PostgreSQL
  DATABASE_URL: env.DATABASE_URL,

  // Telegram transport
  TELEGRAM_TRANSPORT: env.TELEGRAM_TRANSPORT,
  TELEGRAM_WEBHOOK_URL: env.TELEGRAM_WEBHOOK_URL,
  TELEGRAM_WEBHOOK_SECRET: env.TELEGRAM_WEBHOOK_SECRET,
  TELEGRAM_WEBHOOK_PATH: env.TELEGRAM_WEBHOOK_PATH,

  // Server
  PORT: env.PORT,
  SHORT_TERM_WINDOW: env.SHORT_TERM_WINDOW,
  IDLE_TIMEOUT_MS: env.IDLE_TIMEOUT_MS,
  ARCHIVE_TTL_DAYS: env.ARCHIVE_TTL_DAYS,

  // Smart memory reconciliation
  MEMORY_SIMILARITY_THRESHOLD: env.MEMORY_SIMILARITY_THRESHOLD,
  MEMORY_RECONCILE_TOP_K: env.MEMORY_RECONCILE_TOP_K,

  // Per-type memory TTL
  MEMORY_TTL_DAYS: {
    fact: env.MEMORY_TTL_FACT_DAYS,
    summary: env.MEMORY_TTL_SUMMARY_DAYS,
    decision: env.MEMORY_TTL_DECISION_DAYS,
    note: env.MEMORY_TTL_NOTE_DAYS,
    project_context: env.MEMORY_TTL_PROJECT_CONTEXT_DAYS,
    transcript: env.MEMORY_TTL_TRANSCRIPT_DAYS,
  },

  // Voice transcription
  GROQ_API_KEY: env.GROQ_API_KEY,
  WHISPER_URL: env.WHISPER_URL,

  // TTS
  TTS_PROVIDER: env.TTS_PROVIDER,
  TTS_LLM_NORMALIZE: env.TTS_LLM_NORMALIZE,
  YANDEX_API_KEY: env.YANDEX_API_KEY,
  YANDEX_FOLDER_ID: env.YANDEX_FOLDER_ID,
  YANDEX_VOICE: env.YANDEX_VOICE,
  YANDEX_LANG: env.YANDEX_LANG,
  GIGA_ENGINE: env.GIGA_ENGINE,
  GIGA_CACHE_DIR: env.GIGA_CACHE_DIR,
  GIGA_VOICE: env.GIGA_VOICE,
  GIGA_TIMEOUT_MS: env.GIGA_TIMEOUT_MS,
  GIGA_ASR_MODEL_DIR: env.GIGA_ASR_MODEL_DIR,
  GIGA_ASR_IDLE_MINUTES: env.GIGA_ASR_IDLE_MINUTES,
  GIGA_ASR_THREADS: env.GIGA_ASR_THREADS,
  GIGA_ASR_ENGINE: env.GIGA_ASR_ENGINE,
  GIGA_ASR_CACHE_DIR: env.GIGA_ASR_CACHE_DIR,
  GIGA_ASR_TIMEOUT_MS: env.GIGA_ASR_TIMEOUT_MS,
  KOKORO_DTYPE: env.KOKORO_DTYPE,
  KOKORO_VOICE: env.KOKORO_VOICE,

  // Security / paths
  JWT_SECRET: env.JWT_SECRET,
  SECURE_COOKIES: env.SECURE_COOKIES,
  LOGS_DIR: env.LOGS_DIR,
  DOWNLOADS_DIR: env.DOWNLOADS_DIR,
  HOST_DOWNLOADS_DIR: env.HOST_DOWNLOADS_DIR,
  HOST_CLAUDE_CONFIG: env.HOST_CLAUDE_CONFIG,
  HOST_PROJECTS_DIR: env.HOST_PROJECTS_DIR,
  KNOWLEDGE_BASE: env.KNOWLEDGE_BASE,
  KNOWLEDGE_BASE_PATH: env.KNOWLEDGE_BASE_PATH,
  GOODAI_BASE_PATH: env.GOODAI_BASE_PATH,

  // GitHub
  GITHUB_TOKEN: env.GITHUB_TOKEN,
  GITHUB_USERNAME: env.GITHUB_USERNAME,

  // Access control
  ALLOW_ALL_USERS: env.ALLOW_ALL_USERS,

  // Supervisor
  SUPERVISOR_CHAT_ID: env.SUPERVISOR_CHAT_ID,
  SUPERVISOR_TOPIC_ID: env.SUPERVISOR_TOPIC_ID,
} as const;

export type Config = typeof CONFIG;
