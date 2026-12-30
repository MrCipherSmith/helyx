#!/usr/bin/env bun
/**
 * Helyx CLI — setup wizard and management commands.
 *
 * Usage:
 *   bun cli.ts setup          Interactive installation wizard
 *   bun cli.ts start          Start bot (docker compose up)
 *   bun cli.ts stop           Stop bot (docker compose down)
 *   bun cli.ts restart        Rebuild and restart bot
 *   bun cli.ts full-restart   Rebuild bot, bounce sessions and restart the admin daemon
 *   bun cli.ts status         Show bot health and stats
 *   bun cli.ts sessions       List active sessions
 *   bun cli.ts logs           Show bot logs
 *   bun cli.ts backup         Run database backup
 *   bun cli.ts restore <file> Restore the database from a backup
 *   bun cli.ts cleanup        Clean old sessions and data
 *   bun cli.ts connect [dir]  Start CLI session for a project
 *   bun cli.ts mcp-register   Register MCP servers in Claude Code
 */

import { existsSync, readFileSync, writeFileSync, statSync, chmodSync } from "fs";
import { resolve, basename, dirname } from "path";
import { homedir, tmpdir } from "os";
import { windowName, parseWindowNames, partitionByWindow } from "./sessions/tmux-windows.ts";
import { decideTmuxScope, verifyStart, TMUX_SCOPE_UNIT_FILE } from "./sessions/tmux-server.ts";
import {
  decideStartSet,
  decideRecordAfterStart,
  encodeSnapshot,
  decodeSnapshot,
  HOST_STATE_BOOT_ID,
  HOST_STATE_SNAPSHOT,
} from "./sessions/restore-plan.ts";
import { parseFlags, flagValue } from "./utils/cli-flags.ts";
import { channelMcpConfig } from "./utils/channel-mcp-config.ts";
import { resolveMemoryMb, presetsThatFit } from "./utils/host-memory.ts";
import { dashboardEnvLines } from "./utils/dashboard-readiness.ts";
import { classifyCheckout, pruneStaleStopHooks } from "./utils/stop-hook.ts";
import { parseClaudeVersion, useStableChannel } from "./utils/claude-version.ts";
import { ollamaProxyEnabled, ollamaProxyPort } from "./utils/ollama-proxy-settings.ts";
import { HOOK_TOKEN_HEADER, readOrCreateToken } from "./utils/hook-token.ts";
import { isValidProjectName } from "./utils/project-name.ts";
import { takeRestartLease, releaseRestartLease, heldMessage } from "./utils/restart-lease.ts";

// --- ANSI colors ---
const c = {
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

const BOT_DIR = import.meta.dir;

/**
 * Where the helyx-channel MCP server's config lives once it stops being
 * registered at Claude Code's global (`-s user`) scope.
 *
 * That global scope is the 2026-09 keryx incident's root cause: any `claude`
 * process on the machine — a subagent, `keryx shell`, a one-shot `claude -p`
 * for something unrelated — inherits the environment of whatever spawned it,
 * finds this server in ~/.claude.json regardless of project, and can land on
 * a live session's lease (channel/session.ts now refuses to steal from a
 * live one, but the stray registration itself is still waste and still a
 * risk for whatever gap that mitigation doesn't cover). Writing the config to
 * a file next to the repo and loading it only via `--mcp-config` in
 * run-cli.sh's own invocation means a process that was not launched by
 * run-cli.sh — which never passes that flag for itself — does not have this
 * server at all, CLI flags being unlike environment variables in exactly the
 * way that matters here: a child process does not inherit its parent's
 * argv.
 *
 * Not in the repo: it carries TELEGRAM_BOT_TOKEN and DATABASE_URL, so it is
 * `.gitignore`d the same as `.env`.
 */
const CHANNEL_MCP_CONFIG_PATH = `${BOT_DIR}/.helyx-channel.mcp.json`;

async function writeChannelMcpConfig(dbUrl: string, ollamaUrl: string, botToken: string): Promise<void> {
  writePrivate(CHANNEL_MCP_CONFIG_PATH, JSON.stringify(channelMcpConfig(BOT_DIR, dbUrl, ollamaUrl, botToken), null, 2));
}

/** Write a file only its owner can read. `mode` alone does not tighten a file that already exists. */
function writePrivate(path: string, contents: string): void {
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** This installation's shared secret, from the directory the bot's container also mounts. */
function localMcpToken(): string | null {
  return readOrCreateToken(`${process.env.HOME ?? homedir()}/.claude`, {
    exists: existsSync,
    read: (path) => readFileSync(path, "utf8"),
    write: writePrivate,
  });
}

/**
 * Register the HTTP MCP server with the token the bot requires on `/mcp`.
 *
 * `HELYX_PROJECT_PATH` is expanded by Claude Code when the session starts;
 * run-cli.sh exports it so the bot can tell which project is calling.
 */
async function registerHttpMcp(port: string, token: string | null): Promise<boolean> {
  if (!token) {
    console.log(`\n  ${c.yellow("warn:")} no helyx token available — the bot will refuse this MCP server`);
    return false;
  }
  await run(["claude", "mcp", "remove", "helyx", "-s", "user"], { silent: true });
  const config = JSON.stringify({
    type: "http",
    url: `http://localhost:${port}/mcp`,
    headers: { [HOOK_TOKEN_HEADER]: token, "x-helyx-project": "${HELYX_PROJECT_PATH:-}" },
  });
  const added = await run(["claude", "mcp", "add-json", "-s", "user", "helyx", config]);
  return added.ok;
}

// --- Helpers ---

/**
 * `key` names the CLI flag that answers this prompt in unattended mode.
 * Prompts without a key fall back to their default when unattended.
 */
function ask(question: string, defaultValue = "", key?: string): string {
  if (UNATTENDED) return (key ? flag(key) : undefined) ?? defaultValue;
  const suffix = defaultValue ? ` ${c.dim(`[${defaultValue}]`)}` : "";
  process.stdout.write(`  ${question}${suffix}: `);
  const answer = prompt("")?.trim() ?? "";
  return answer || defaultValue;
}

/**
 * `values` maps flag values to option indices, so unattended runs say
 * `--provider anthropic` rather than `--provider 1`; without it the flag takes
 * a 1-based option number.
 */
function askChoice(question: string, options: string[], key?: string, values?: string[]): number {
  if (UNATTENDED) {
    const v = key ? flag(key) : undefined;
    if (v === undefined) return 0;
    const idx = values ? values.indexOf(v) : parseInt(v, 10) - 1;
    if (idx < 0 || idx >= options.length) {
      fatal(`--${key}: unknown value "${v}"${values ? ` (expected: ${values.join(", ")})` : ""}`);
    }
    return idx;
  }
  console.log(`\n  ${c.bold(question)}`);
  options.forEach((opt, i) => console.log(`  ${c.cyan(`${i + 1}.`)} ${opt}`));
  const answer = ask(">");
  const idx = parseInt(answer) - 1;
  if (idx >= 0 && idx < options.length) return idx;
  return 0;
}

/** Yes/no prompt. `--flag` means yes, `--no-flag` means no. */
function askYesNo(question: string, defaultYes: boolean, key: string): boolean {
  if (UNATTENDED) {
    if (flag(key) !== undefined) return flag(key) !== "false";
    if (flag(`no-${key}`) !== undefined) return false;
    return defaultYes;
  }
  return askChoice(question, defaultYes ? ["Yes", "No"] : ["No", "Yes"]) === (defaultYes ? 0 : 1);
}

/**
 * Multi-select checkbox prompt. Returns a Set of selected indices.
 * Items in `required` are always checked and shown as [✓ locked].
 * User enters comma-separated numbers to toggle, or Enter to confirm.
 */
function askMultiCheck(question: string, options: string[], required: number[] = []): Set<number> {
  // Unattended runs take the required set — there is no flag shape that
  // expresses an arbitrary multi-select cleanly, and the required items are
  // exactly the defensible default.
  if (UNATTENDED) return new Set<number>(required);
  const selected = new Set<number>(required);
  console.log(`\n  ${c.bold(question)}`);
  console.log(c.dim("  Enter numbers to toggle, Enter to confirm (required items are locked)"));

  const render = () => {
    options.forEach((opt, i) => {
      const isRequired = required.includes(i);
      const isSelected = selected.has(i);
      const box = isSelected ? c.green("✓") : " ";
      const lock = isRequired ? c.dim(" (required)") : "";
      console.log(`  [${box}] ${c.cyan(`${i + 1}.`)} ${opt}${lock}`);
    });
  };

  while (true) {
    render();
    const answer = ask(">").trim();
    if (!answer) break;
    for (const part of answer.split(",")) {
      const idx = parseInt(part.trim()) - 1;
      if (idx < 0 || idx >= options.length) continue;
      if (required.includes(idx)) continue; // can't uncheck required
      if (selected.has(idx)) selected.delete(idx);
      else selected.add(idx);
    }
    console.log();
  }
  return selected;
}

async function run(cmd: string[], opts?: { cwd?: string; silent?: boolean; stream?: boolean }): Promise<{ ok: boolean; output: string }> {
  const stream = opts?.stream ?? false;
  const proc = Bun.spawn(cmd, {
    cwd: opts?.cwd ?? BOT_DIR,
    stdout: stream ? "inherit" : "pipe",
    stderr: stream ? "inherit" : "pipe",
  });
  if (stream) {
    const code = await proc.exited;
    return { ok: code === 0, output: "" };
  }
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (!opts?.silent && code !== 0 && stderr) {
    console.error(c.red(`  Error: ${stderr.trim()}`));
  }
  return { ok: code === 0, output: stdout.trim() };
}

function step(msg: string) {
  process.stdout.write(`  ${msg}...`);
}

function done() {
  console.log(` ${c.green("done")}`);
}

function fail(msg?: string) {
  console.log(` ${c.red(msg ?? "failed")}`);
}

// --- Unattended mode ---
//
// Every wizard prompt already routes through ask/askChoice/askMultiCheck, so
// teaching those three to resolve from flags is enough to make the whole wizard
// non-interactive — no prompt needs individual handling.
//
// Passing --profile switches the run to unattended. A missing required value is
// then a named error, never a silent fallback to a prompt: a provisioning
// script must fail loudly rather than block forever on stdin nobody is reading.

let FLAGS: Record<string, string> = {};
let UNATTENDED = false;

function flag(key: string): string | undefined {
  return flagValue(FLAGS, key);
}

function fatal(msg: string): never {
  console.error(`\n  ${c.red("error")}: ${msg}\n`);
  process.exit(1);
}

function requireFlag(key: string, what: string): string {
  const v = flag(key);
  if (v === undefined) fatal(`--${key} is required in unattended mode (${what})`);
  return v;
}

// --- Deployment profiles ---

type ProfileId = "minimal" | "local" | "full";

interface Profile {
  id: ProfileId;
  label: string;
  /** Dashboard default. It is an axis of its own, not a function of host size. */
  dashboard: boolean;
  /** Whether the wizard even raises the dashboard question. */
  askDashboard: boolean;
  /** Local inference via Ollama. */
  ollama: boolean;
  ttsDefault: string;
}

const PROFILES: Record<ProfileId, Profile> = {
  minimal: {
    id: "minimal",
    label: "minimal — everything through APIs. 2 GB / 2 vCPU / 30 GB",
    dashboard: false,
    askDashboard: false,
    ollama: false,
    ttsDefault: "none",
  },
  local: {
    id: "local",
    label: "local — Ollama with light models, Piper TTS, offline. 6 GB / 4 vCPU / 40 GB",
    dashboard: false,
    askDashboard: true,
    ollama: true,
    ttsDefault: "piper",
  },
  full: {
    id: "full",
    label: "full — Mini App on, heavy models allowed. 16 GB / 4 vCPU / 80 GB",
    dashboard: true,
    askDashboard: false,
    ollama: true,
    ttsDefault: "auto",
  },
};

// --- Local model presets ---
//
// The preset id is the stable contract; which model backs it is a maintenance
// decision that will drift as models are released. Selected on multilingual
// competence rather than raw capability: the local model's harder job is
// SUMMARIZE_MODEL over conversation history, not chat.

interface Preset {
  id: string;
  model: string;
  /** Rough memory needed to serve it. Estimated, not benchmarked. */
  ramMb: number;
  label: string;
}

const MODEL_PRESETS: Preset[] = [
  { id: "tiny", model: "qwen3:1.7b", ramMb: 2500, label: "tiny — qwen3:1.7b (1.4 GB download, 40K context)" },
  { id: "small", model: "qwen3:4b", ramMb: 4500, label: "small — qwen3:4b (2.5 GB download, 256K context)" },
  { id: "heavy", model: "geekom-model-1", ramMb: 12000, label: "heavy — geekom-model-1 (9.3 GB download)" },
];

/**
 * Memory available to this machine, in MB. Prefers the cgroup limit over the
 * host total, so a container is not told it has the whole host to play with.
 * Returns null when it cannot tell — the caller warns rather than guessing.
 */
/**
 * Available memory in MB, or null when none of the sources answer.
 *
 * Reading a file is the only impure part; the source order, the fallthrough
 * and every parse live in utils/host-memory.ts, where they are tested.
 */
function availableMemoryMb(): number | null {
  return resolveMemoryMb((path) => readFileSync(path, "utf8"));
}

// --- Setup wizard ---

async function setup() {
  FLAGS = parseFlags(process.argv.slice(3));
  UNATTENDED = flag("profile") !== undefined;

  console.log(`\n  ${c.bold("Helyx Setup")}`);
  console.log(`  ${"─".repeat(40)}\n`);

  // Refuse to clobber a working installation.
  //
  // This wizard writes .env in the repository directory and, further down,
  // recreates the Docker services. Run by accident inside a live install — a
  // provisioning script pointed at the wrong path, a re-run to "check
  // something" — that silently replaces the operator's credentials and
  // restarts the bot with them. .env is gitignored, so there is nothing to
  // restore from.
  const envPath = `${BOT_DIR}/.env`;
  if (existsSync(envPath) && flag("force") === undefined) {
    console.log(c.red("  .env already exists — refusing to overwrite it.\n"));
    console.log(`  This directory holds a configured installation. Re-running setup`);
    console.log(`  would replace its credentials and restart its services.\n`);
    console.log(`  To reconfigure anyway:  ${c.cyan("helyx setup --force")}`);
    console.log(c.dim(`  A copy is kept at .env.bak when --force is used.\n`));
    process.exit(1);
  }

  // 0. Profile — decides every default below, so it comes first and the rest
  //    of the wizard only asks what the chosen profile actually needs.
  const profileIds: ProfileId[] = ["minimal", "local", "full"];
  const profileIdx = askChoice(
    "Deployment profile:",
    profileIds.map((id) => PROFILES[id].label),
    "profile",
    profileIds,
  );
  const profile = PROFILES[profileIds[profileIdx]!]!;
  if (!UNATTENDED) console.log(c.dim(`\n  Profile: ${profile.id}`));

  // 1. Deployment type. `minimal` exists to be answered quickly, and Docker is
  //    the answer for it — asking would spend one of its few questions on a
  //    decision it has already made. --deploy still overrides.
  const useDocker = profile.id === "minimal" && flag("deploy") === undefined
    ? true
    : askChoice("Deployment type:", [
        "Docker (recommended — PostgreSQL included)",
        "Manual (PostgreSQL + Ollama already installed)",
      ], "deploy", ["docker", "manual"]) === 0;

  // 2. Telegram
  console.log();
  const botToken = UNATTENDED
    ? requireFlag("bot-token", "Telegram bot token from @BotFather")
    : ask("Telegram Bot Token (from @BotFather)");
  if (!botToken) {
    console.log(c.red("\n  Bot token is required. Get one from @BotFather in Telegram."));
    return;
  }
  const allowedUsers = UNATTENDED
    ? requireFlag("allowed-users", "comma-separated Telegram user IDs")
    : ask("Your Telegram User ID");
  if (!allowedUsers) {
    console.log(c.red("\n  User ID is required. Send /start to @userinfobot to get yours."));
    return;
  }

  // 2b. Dashboard. Deliberately not tied to the profile's host size: it is a
  //     separate axis, and `webhook` transport publishes this same HTTP server
  //     through a tunnel, so the dashboard's routes become reachable with only
  //     their own auth in front. That surface is opted into, never inherited.
  let enableDashboard = profile.dashboard;
  if (profile.askDashboard) {
    console.log();
    enableDashboard = askYesNo("Enable the Telegram Mini App?", false, "dashboard");
  } else if (UNATTENDED && (flag("dashboard") !== undefined || flag("no-dashboard") !== undefined)) {
    enableDashboard = askYesNo("", profile.dashboard, "dashboard");
  }

  // 3. LLM provider. Optional: Claude Code sessions do not use it. Without one,
  //    session summaries and /standalone fall back to a local Ollama.
  //    A bare --api-key still means Anthropic, as it did when that was the default.
  if (UNATTENDED && flag("provider") === undefined && flag("api-key") !== undefined) FLAGS.provider = "anthropic";
  const providerIdx = askChoice("LLM provider for session summaries (optional):", [
    "None (Claude Code sessions work without it)",
    "Anthropic (best quality, requires API key)",
    "Google AI (Gemma 4 models, free tier available)",
    "OpenRouter (many models, free & paid)",
    "Ollama (local, free)",
  ], "provider", ["none", "anthropic", "google", "openrouter", "ollama"]);

  let anthropicKey = "";
  let googleAiKey = "";
  let googleAiModel = "gemma-4-31b-it";
  let openrouterKey = "";
  let openrouterModel = "qwen/qwen3-235b-a22b:free";
  let ollamaModel = "geekom-model-1";

  if (providerIdx === 1) {
    anthropicKey = UNATTENDED ? requireFlag("api-key", "Anthropic API key") : ask("Anthropic API Key", "", "api-key");
  } else if (providerIdx === 2) {
    googleAiKey = UNATTENDED ? requireFlag("api-key", "Google AI API key") : ask("Google AI API Key", "", "api-key");
    googleAiModel = ask("Google AI Model", "gemma-4-31b-it", "model");
  } else if (providerIdx === 3) {
    openrouterKey = UNATTENDED ? requireFlag("api-key", "OpenRouter API key") : ask("OpenRouter API Key", "", "api-key");
    openrouterModel = ask("OpenRouter Model", "qwen/qwen3-235b-a22b:free", "model");
  } else if (providerIdx === 4) {
    ollamaModel = ask("Ollama Chat Model", MODEL_PRESETS[0]!.model, "model");
  }

  // 3b. Local Ollama for embeddings + summarization.
  //     Skipped entirely in `minimal`, which is API-only by definition.
  let ollamaEmbeddingModel = "";
  let summarizeModel = "";

  if (profile.ollama) {
    console.log();
    const ollamaDetected = await fetch("http://localhost:11434/api/tags", { signal: AbortSignal.timeout(2000) })
      .then((r) => r.ok)
      .catch(() => false);

    if (ollamaDetected) {
      console.log(`  ${c.green("✓")} Ollama detected at localhost:11434`);

      // Offer only presets this machine can actually serve. Choosing a model
      // the host cannot run is a failure that surfaces at first use, long
      // after setup reported success.
      const mem = availableMemoryMb();
      const fits = presetsThatFit(MODEL_PRESETS, mem);

      if (mem === null) {
        console.log(c.yellow("  Could not determine available memory — all presets shown, pick with care."));
      } else {
        console.log(c.dim(`  Detected ${Math.round(mem / 1024 * 10) / 10} GB available.`));
      }

      if (fits.length === 0) {
        console.log(c.yellow(`  No local model preset fits ${mem} MB. Falling back to the API provider`));
        console.log(c.dim("  for summarization; semantic memory search stays disabled.\n"));
      } else {
        if (mem !== null && fits.length < MODEL_PRESETS.length) {
          const hidden = MODEL_PRESETS.filter((p) => p.ramMb > mem).map((p) => p.id);
          console.log(c.dim(`  Hidden (need more memory): ${hidden.join(", ")}`));
        }
        const useIdx = askChoice("Use Ollama for memory search + summarization?", [
          "Yes — free and offline",
          "No — use the main LLM provider",
        ], "use-ollama", ["yes", "no"]);

        if (useIdx === 0) {
          const presetIdx = askChoice(
            "Local model preset:",
            fits.map((p) => p.label),
            "model-preset",
            fits.map((p) => p.id),
          );
          const preset = fits[presetIdx]!;
          ollamaEmbeddingModel = ask("Embedding model", "nomic-embed-text", "embedding-model");
          summarizeModel = preset.model;
          if (providerIdx === 0 || providerIdx === 4) ollamaModel = preset.model;
          console.log(c.dim(`  Summarization: ${preset.model}`));
        }
      }
    } else {
      console.log(c.dim("  Ollama not detected. Semantic memory search and local summarization will be disabled."));
      console.log(c.dim("  Install later: https://ollama.com/download → ollama pull nomic-embed-text\n"));
    }
  }

  // 4. Telegram transport. Webhook needs a domain and a tunnel, which is not a
  //    `minimal` starting point — polling works everywhere. --transport still
  //    overrides for anyone who has the domain ready.
  const useWebhook = profile.id === "minimal" && flag("transport") === undefined
    ? false
    : askChoice("Telegram transport:", [
        "Polling (default — works everywhere, no domain needed)",
        "Webhook (requires public URL, e.g. via Cloudflare Tunnel)",
      ], "transport", ["polling", "webhook"]) === 1;

  let webhookUrl = "";
  let webhookSecret = "";
  if (useWebhook) {
    console.log(c.dim("\n  Webhook requires a public HTTPS URL pointing to this bot."));
    console.log(c.dim("  If your server is behind Cloudflare Tunnel:"));
    console.log(c.dim("    cloudflared tunnel route dns <tunnel-name> bot.yourdomain.com"));
    console.log(c.dim("  Then the URL would be: https://bot.yourdomain.com/telegram/webhook"));
    console.log(c.dim("  The secret is any random string to verify requests from Telegram.\n"));
    webhookUrl = UNATTENDED
      ? requireFlag("webhook-url", "public HTTPS URL for the Telegram webhook")
      : ask("Webhook URL (e.g. https://bot.yourdomain.com/telegram/webhook)", "", "webhook-url");
    if (!webhookUrl) {
      console.log(c.red("\n  Webhook URL is required."));
      return;
    }
    webhookSecret = ask("Webhook secret (random string)", crypto.randomUUID(), "webhook-secret");
  }

  // 5. Voice transcription (Groq).
  //    Optional everywhere, so `minimal` takes it from a flag if given and
  //    otherwise leaves it empty; it can be added to .env at any time.
  const groqKey = profile.id === "minimal"
    ? (flag("groq-key") ?? "")
    : (console.log(), ask("Groq API Key for voice transcription (Enter to skip, free at console.groq.com)", "", "groq-key"));

  // 6. TTS (voice output).
  //    `minimal` has no local synthesis by definition, so it never reaches the
  //    Piper branch and never downloads a 60 MB voice it will not use.
  const ttsProviders = ["auto", "piper", "yandex", "none"] as const;
  let ttsProvider: (typeof ttsProviders)[number] = profile.ttsDefault as (typeof ttsProviders)[number];

  if (profile.id === "minimal") {
    // No local synthesis by definition, and no prompt: off unless --tts says otherwise.
    const chosen = flag("tts") ?? "none";
    if (!(ttsProviders as readonly string[]).includes(chosen)) {
      fatal(`--tts: unknown value "${chosen}" (expected: ${ttsProviders.join(", ")})`);
    }
    ttsProvider = chosen as (typeof ttsProviders)[number];
  } else {
    console.log();
    console.log(`  ${c.bold("TTS (voice output)")}`);
    const ttsIdx = askChoice("TTS provider:", [
      "auto (Piper → Yandex, recommended)",
      "Piper (local, Russian, offline — free)",
      "Yandex SpeechKit (Russian, best quality)",
      "Disable TTS",
    ], "tts", [...ttsProviders]);
    // Unattended with no --tts takes the profile's default rather than the
    // first menu entry, so `local` gets piper as its contract promises.
    ttsProvider = UNATTENDED && flag("tts") === undefined
      ? (profile.ttsDefault as (typeof ttsProviders)[number])
      : (ttsProviders[ttsIdx] ?? "auto");
  }

  let piperDir = "";
  let piperModel = "";
  let yandexApiKey = "";
  let yandexFolderId = "";
  let yandexVoice = "alena";
  let yandexLang = "ru-RU";
  let piperModelEn = "en_US-lessac-medium.onnx";
  let piperModelRu = "";
  let downloadPiperVoices = false;

  // Piper voice catalog: [label, filename, huggingface path]
  const PIPER_VOICES: Array<{ label: string; file: string; hfPath: string }> = [
    { label: "English — en_US-lessac-medium (male, neutral)", file: "en_US-lessac-medium.onnx", hfPath: "en/en_US/lessac/medium/en_US-lessac-medium.onnx" },
    { label: "Russian — ru_RU-irina-medium (female, neutral)", file: "ru_RU-irina-medium.onnx", hfPath: "ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx" },
    { label: "Russian — ru_RU-denis-medium (male)", file: "ru_RU-denis-medium.onnx", hfPath: "ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx" },
    { label: "German — de_DE-thorsten-medium (male)", file: "de_DE-thorsten-medium.onnx", hfPath: "de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx" },
    { label: "Spanish — es_ES-sharvard-medium (male)", file: "es_ES-sharvard-medium.onnx", hfPath: "es/es_ES/sharvard/medium/es_ES-sharvard-medium.onnx" },
    { label: "French — fr_FR-upmc-medium (male)", file: "fr_FR-upmc-medium.onnx", hfPath: "fr/fr_FR/upmc/medium/fr_FR-upmc-medium.onnx" },
  ];
  const PIPER_HF_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/main";

  if (ttsProvider === "piper" || ttsProvider === "auto") {
    console.log(c.dim("\n  Piper: local TTS, works offline. Requires piper binary + voice files."));
    piperDir = ask("Piper directory (Enter for default)", "");

    const voiceLabels = PIPER_VOICES.map(v => v.label);
    const selectedVoices = askMultiCheck("Select voices to download:", voiceLabels, [0]); // English (index 0) required

    // Pick model filenames for primary EN and RU
    const selectedVoiceList = [...selectedVoices].map(i => PIPER_VOICES[i]!);
    const enVoice = selectedVoiceList.find(v => v.file.startsWith("en_US"));
    const ruVoice = selectedVoiceList.find(v => v.file.startsWith("ru_RU"));
    piperModelEn = enVoice?.file ?? "en_US-lessac-medium.onnx";
    piperModelRu = ruVoice?.file ?? "";
    piperModel = piperModelRu || piperModelEn; // backward-compat primary model

    const doDownload = askChoice("Download selected voice models now?", ["Yes", "No"]);
    downloadPiperVoices = doDownload === 0;

    if (downloadPiperVoices) {
      const voicesDir = (piperDir || `${BOT_DIR}/piper`) + "/voices";
      await run(["mkdir", "-p", voicesDir], { silent: true });
      for (const idx of selectedVoices) {
        const voice = PIPER_VOICES[idx]!;
        const destOnnx = `${voicesDir}/${voice.file}`;
        const destJson = `${destOnnx}.json`;
        if (existsSync(destOnnx)) {
          console.log(`  ${c.dim(`  ${voice.file} — already exists, skipping`)}`);
          continue;
        }
        step(`Downloading ${voice.file}`);
        const dl = await run(["curl", "-fsSL", "-o", destOnnx, `${PIPER_HF_BASE}/${voice.hfPath}`]);
        dl.ok ? done() : fail("download failed");
        // also download .json config
        await run(["curl", "-fsSL", "-o", destJson, `${PIPER_HF_BASE}/${voice.hfPath}.json`], { silent: true });
      }
    }
  }

  if (ttsProvider === "yandex" || ttsProvider === "auto") {
    console.log();
    yandexApiKey = ask("Yandex SpeechKit API Key (Enter to skip)");
    if (yandexApiKey) {
      yandexFolderId = ask("Yandex Folder ID");
      const voiceIdx = askChoice("Yandex voice:", [
        "alena (female, neutral)",
        "filipp (male, neutral)",
        "jane (female, friendly)",
        "omazh (female, emotional)",
        "zahar (male, confident)",
      ]);
      yandexVoice = ["alena", "filipp", "jane", "omazh", "zahar"][voiceIdx] ?? "alena";
      const langIdx = askChoice("Language:", ["ru-RU (Russian)", "en-US (English)", "kk-KK (Kazakh)"]);
      yandexLang = ["ru-RU", "en-US", "kk-KK"][langIdx] ?? "ru-RU";
    }
  }

  // 7. Database password. In `minimal` a random one is generated rather than
  //    asked for: the database is not reachable from outside the compose
  //    network, so the value is an implementation detail, and "helyx_secret"
  //    is a worse default than something nobody has to remember.
  const dbPassword = profile.id === "minimal" && flag("db-password") === undefined
    ? crypto.randomUUID().replace(/-/g, "")
    : ask("PostgreSQL password", "helyx_secret", "db-password");

  // 8. Port
  const port = profile.id === "minimal" && flag("port") === undefined
    ? "3847"
    : ask("Bot port", "3847", "port");

  // Generate .env
  console.log();
  step("Creating .env");

  const dbUrl = useDocker
    ? `postgres://helyx:${dbPassword}@localhost:5433/helyx`
    : `postgres://helyx:${dbPassword}@localhost:5432/helyx`;

  const envLines = [
    "# Deployment",
    `HELYX_PROFILE=${profile.id}`,
    // Written explicitly on every fresh install. An .env that predates this
    // flag has no such line, and config.ts treats "absent" as enabled so
    // existing deployments keep their dashboard across an upgrade.
    //
    // Both halves of one answer: ENABLE_DASHBOARD is read at runtime,
    // WITH_DASHBOARD is a build argument whose default is false, and the
    // Dockerfile then creates the dist directories empty. An install that wrote
    // only the first produced a bot serving a dashboard it did not have — a
    // Mini App reading `Not Found` with nothing in the log to say why. They are
    // written by one function so they cannot drift apart again.
    ...dashboardEnvLines(enableDashboard),
    "",
    "# Telegram",
    `TELEGRAM_BOT_TOKEN=${botToken}`,
    `ALLOWED_USERS=${allowedUsers}`,
    `TELEGRAM_TRANSPORT=${useWebhook ? "webhook" : "polling"}`,
    ...(useWebhook ? [
      `TELEGRAM_WEBHOOK_URL=${webhookUrl}`,
      `TELEGRAM_WEBHOOK_SECRET=${webhookSecret}`,
    ] : []),
    "",
    "# LLM provider (optional: session summaries and /standalone)",
    `ANTHROPIC_API_KEY=${anthropicKey}`,
    `CLAUDE_MODEL=claude-sonnet-4-20250514`,
    `MAX_TOKENS=8192`,
    `GOOGLE_AI_API_KEY=${googleAiKey}`,
    `GOOGLE_AI_MODEL=${googleAiModel}`,
    `OPENROUTER_API_KEY=${openrouterKey}`,
    `OPENROUTER_MODEL=${openrouterModel}`,
    `OPENROUTER_BASE_URL=https://openrouter.ai/api/v1`,
    `OLLAMA_CHAT_MODEL=${ollamaModel}`,
    "",
    "# PostgreSQL",
    `DATABASE_URL=${dbUrl}`,
    `POSTGRES_PASSWORD=${dbPassword}`,
    "",
    "# Ollama (embeddings + local summarization)",
    `OLLAMA_URL=http://localhost:11434`,
    // Empty in `minimal`: no embedding model means semantic memory search is
    // off, which is the intended trade for an API-only deployment.
    `EMBEDDING_MODEL=${ollamaEmbeddingModel}`,
    // The commented-out suggestion matches the default the rest of the tree
    // already uses — `config.ts`, `.env.example` and the `heavy` preset all say
    // geekom-model-1. It used to say qwen3:1.7b, which agreed with none of them.
    // (Both are names local to whichever host runs the wizard; the point is that
    // the four places now name the same one.) Raised in review.
    ...(summarizeModel ? [`SUMMARIZE_MODEL=${summarizeModel}`] : [`# SUMMARIZE_MODEL=geekom-model-1`]),
    "",
    "# Voice transcription",
    `GROQ_API_KEY=${groqKey}`,
    `WHISPER_URL=http://localhost:9000`,
    "",
    "# TTS (voice output)",
    `TTS_PROVIDER=${ttsProvider}`,
    ...(piperDir ? [`PIPER_DIR=${piperDir}`] : []),
    ...(piperModelEn ? [`PIPER_MODEL_EN=${piperModelEn}`] : []),
    ...(piperModelRu ? [`PIPER_MODEL_RU=${piperModelRu}`] : []),
    ...(piperModel ? [`PIPER_MODEL=${piperModel}`] : []),
    `YANDEX_API_KEY=${yandexApiKey}`,
    `YANDEX_FOLDER_ID=${yandexFolderId}`,
    `YANDEX_VOICE=${yandexVoice}`,
    `YANDEX_LANG=${yandexLang}`,
    "",
    "# Server",
    `PORT=${port}`,
    `SHORT_TERM_WINDOW=20`,
    `IDLE_TIMEOUT_MS=900000`,
    "",
    "# Host paths (used inside Docker to verify project existence)",
    `HOST_HOME=${process.env.HOME ?? "/root"}`,
    `HOST_PROJECTS_DIR=${process.env.HOME ?? "/root"}`,
  ];

  // --force reached this point over an existing file: keep a copy, since .env
  // is gitignored and holds the only copy of the operator's credentials.
  if (existsSync(envPath)) {
    writePrivate(`${envPath}.bak`, readFileSync(envPath, "utf8"));
  }
  writePrivate(envPath, envLines.join("\n") + "\n");
  done();
  if (existsSync(`${envPath}.bak`)) console.log(c.dim("  Previous .env saved as .env.bak"));

  // Ensure required dirs exist with correct ownership (before Docker creates them as root)
  await run(["mkdir", "-p", `${BOT_DIR}/logs`], { silent: true });
  await run(["mkdir", "-p", `${BOT_DIR}/downloads`], { silent: true });

  // Install dependencies
  step("Installing dependencies");
  const install = await run(["bun", "install", "--frozen-lockfile"]);
  install.ok ? done() : fail();

  // Start services.
  //
  // Never automatic when unattended: a provisioning run should produce a
  // configured directory and stop there, leaving the decision to start or
  // restart anything to whoever is driving it. `--start` opts in.
  const mayStart = !UNATTENDED || flag("start") !== undefined;
  if (useDocker && !mayStart) {
    console.log(c.dim("\n  Configured. Services not started (unattended run)."));
    console.log(`  Start them with: ${c.cyan("docker compose up -d")}\n`);
  }
  if (useDocker && mayStart) {
    step("Starting Docker services");
    const up = await run(["docker", "compose", "up", "-d", "--build"]);
    up.ok ? done() : fail();

    // Wait for DB
    step("Waiting for database");
    for (let i = 0; i < 30; i++) {
      const check = await run(["docker", "compose", "exec", "-T", "postgres", "pg_isready", "-U", "helyx"], { silent: true });
      if (check.ok) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    done();
  } else {
    console.log(`\n  ${c.yellow("Ensure PostgreSQL and Ollama are running before continuing.")}`);
    ask("Press Enter when ready");
  }

  // Run migrations
  step("Running database migrations");
  if (useDocker) {
    // Migrations run automatically on bot start, but verify
    await new Promise((r) => setTimeout(r, 3000));
    const health = await run(["curl", "-sf", `http://localhost:${port}/health`], { silent: true });
    health.ok ? done() : fail("bot not responding yet, migrations may still be running");
  } else {
    const migrate = await run(["bun", "memory/db.ts"]);
    migrate.ok ? done() : fail();
  }

  // Register MCP servers
  step("Registering MCP servers in Claude Code");
  // Old global registration — removed on every setup/update so a machine that
  // configured helyx before this file existed does not keep the stray entry
  // (see CHANNEL_MCP_CONFIG_PATH's comment for why global scope is the bug).
  await run(["claude", "mcp", "remove", "helyx-channel", "-s", "user"], { silent: true });

  await registerHttpMcp(String(port), localMcpToken());

  await writeChannelMcpConfig(dbUrl, "http://localhost:11434", botToken);
  done();

  await installMcpSharedServices();

  // Copy CLAUDE.md template
  step("Setting up global CLAUDE.md");
  const claudeMdPath = `${process.env.HOME}/.claude/CLAUDE.md`;
  if (!existsSync(claudeMdPath)) {
    const template = `# Global CLAUDE.md

## Telegram Status Updates

When responding to Telegram channel messages (messages from \`notifications/claude/channel\`), call \`update_status\` before each major step to keep the user informed. Use the \`chat_id\` from the channel message metadata.

Examples:
- Before reading files: \`update_status(chat_id, "Reading files...")\`
- Before running commands: \`update_status(chat_id, "Running git status...")\`
- Before editing: \`update_status(chat_id, "Editing code...")\`
- Before analysis: \`update_status(chat_id, "Analyzing...")\`

Keep status messages short (under 50 chars). The status is automatically deleted when you call \`reply\`.

## Project Memory

### Session start
At the beginning of any session where you will do significant work on a codebase,
call \`search_project_context(query="project architecture constraints conventions")\`
to load facts saved in previous sessions.

### Search memory proactively
Call \`recall(query="<topic>")\` before exploring unfamiliar code or starting a new task:
- Before touching a subsystem: \`recall("auth")\`, \`recall("database schema")\`
- When you see an unfamiliar pattern: \`recall("<pattern>")\`
- Before implementing something significant: \`recall("<feature area>")\`

### Save facts during work
Call \`remember(type="fact", tags=["project", "<category>"])\` when you discover:
- Architecture decisions and why they were made
- Non-obvious constraints (hardcoded ports, required env vars, ordering dependencies)
- Important file roles, setup quirks, naming conventions, gotchas

Write as self-contained sentences. Good: \`"Port 3847 serves both MCP and dashboard via the same HTTP server"\`
`;
    await Bun.write(claudeMdPath, template);
    done();
  } else {
    console.log(` ${c.yellow("exists, skipping")}`);
  }

  // Register Stop hook for auto fact extraction
  step("Registering Stop hook for memory auto-save");
  const hookResult = await setupStopHook();
  if (hookResult.status === "skipped") {
    console.log(` ${c.yellow(`skipped (${hookResult.reason})`)}`);
  } else if (hookResult.status === "pruned") {
    console.log(` ${c.yellow(`removed ${hookResult.removed} stale entr${hookResult.removed === 1 ? "y" : "ies"}`)}`);
  } else if (hookResult.status === "present") {
    console.log(` ${c.yellow("already registered")}`);
  } else {
    done();
  }

  // Register PreToolUse hook so Claude's own questions reach Telegram
  step("Registering AskUserQuestion hook for questions in Telegram");
  const askHookResult = await setupAskQuestionHook();
  if (askHookResult.status === "skipped") {
    console.log(` ${c.yellow(`skipped (${askHookResult.reason})`)}`);
  } else if (askHookResult.status === "pruned") {
    console.log(` ${c.yellow(`removed ${askHookResult.removed} stale entr${askHookResult.removed === 1 ? "y" : "ies"}`)}`);
  } else if (askHookResult.status === "present") {
    console.log(` ${c.yellow("already registered")}`);
  } else {
    done();
  }

  // Register PreCompact hook so the summary is written before the fold
  step("Registering PreCompact hook to summarize before context folds");
  const compactHookResult = await setupPreCompactHook();
  if (compactHookResult.status === "skipped") {
    console.log(` ${c.yellow(`skipped (${compactHookResult.reason})`)}`);
  } else if (compactHookResult.status === "pruned") {
    console.log(` ${c.yellow(`removed ${compactHookResult.removed} stale entr${compactHookResult.removed === 1 ? "y" : "ies"}`)}`);
  } else if (compactHookResult.status === "present") {
    console.log(` ${c.yellow("already registered")}`);
  } else {
    done();
  }

  await setupStableChannel();

  // Install systemd service (helyx@USER) for auto-start on boot.
  //
  // Linux-only: systemd does not exist on macOS, and `sudo cp` into
  // /etc/systemd/system there fails the same way a missing sudo does,
  // reporting "no sudo" for a host where sudo was never the problem.
  step("Installing systemd service");
  if (process.platform !== "linux") {
    console.log(` ${c.yellow("skipped")} (systemd is Linux-only, this host is ${process.platform})`);
  } else {
    const svcUser = process.env.USER ?? basename(homedir());
    const svcSrc = resolve(BOT_DIR, "scripts/helyx.service");
    const svcDst = `/etc/systemd/system/helyx@${svcUser}.service`;

    // The checked-in template hardcodes /home/%i/bots/helyx and
    // .../.local/bin/helyx — the default install location. HELYX_DIR (which
    // install.sh advertises) puts the checkout somewhere else, and a unit
    // copied verbatim would then start the wrong directory, or nothing.
    const template = readFileSync(svcSrc, "utf8");
    const rendered = template
      .replaceAll("/home/%i/bots/helyx", BOT_DIR)
      .replaceAll("/home/%i/.local/bin/helyx", `${homedir()}/.local/bin/helyx`);
    const tmpSvc = `${tmpdir()}/helyx-${svcUser}.service`;
    await Bun.write(tmpSvc, rendered);

    const svcCopy = await run(["sudo", "cp", tmpSvc, svcDst]);
    if (svcCopy.ok) {
      await run(["sudo", "systemctl", "daemon-reload"], { silent: true });
      await run(["sudo", "systemctl", "enable", `helyx@${svcUser}`], { silent: true });
      done();
    } else {
      console.log(` ${c.yellow("skipped")} (no sudo — run manually):`);
      console.log(`    sudo cp ${tmpSvc} ${svcDst}`);
      console.log(`    sudo systemctl enable --now helyx@${svcUser}`);
    }
  }

  // Register projects
  console.log(`  ${c.bold("Add projects (optional)")}`);
  console.log(`  You can register project directories now, or later with ${c.cyan("helyx add .")}\n`);
  let addMore = true;
  while (addMore) {
    const projPath = ask("Project path to register (Enter to skip)");
    if (!projPath) break;

    const absPath = resolve(projPath);
    if (!existsSync(absPath)) {
      console.log(c.red(`  Path not found: ${absPath}`));
      continue;
    }

    // Run registration inside the container — avoids Docker bridge NAT causing 401/403
    const result = await run([
      "docker", "compose", "exec", "-T", "bot",
      "bun", "/app/cli.ts", "_register",
      "--path", absPath,
      "--name", basename(absPath),
    ]);
    if (!result.ok) {
      console.log(c.yellow(`  Add later with: helyx add ${absPath}`));
    }

    const again = ask("Add another project? (y/N)", "N");
    addMore = again.toLowerCase() === "y";
  }

  // Summary
  console.log(`\n  ${c.green(c.bold("Setup complete!"))}\n`);
  console.log(`  ${c.bold("Next steps:")}\n`);
  console.log(`  1. Start all project sessions:`);
  console.log(`    ${c.cyan("helyx up")}\n`);
  console.log(`  2. (Optional) Set up Telegram Forum for per-project topics:`);
  console.log(`    • Create a Telegram supergroup and enable Topics`);
  console.log(`    • Add the bot as admin with ${c.bold("Manage Topics")} permission`);
  console.log(`    • Send ${c.cyan("/forum_setup")} in the group\n`);
  console.log(`  3. Add projects:`);
  console.log(`    ${c.cyan("/project_add /path/to/project")} — in Telegram`);
  console.log(`    ${c.cyan("helyx add /path/to/project")} — from CLI\n`);
  console.log(`  Manage the bot:`);
  console.log(`    ${c.cyan("helyx up")}       — start all sessions`);
  console.log(`    ${c.cyan("helyx bounce")}   — restart all sessions`);
  console.log(`    ${c.cyan("helyx ps")}       — list session status`);
  console.log(`    ${c.cyan("helyx down")}     — stop all sessions\n`);
}

// --- Stop hook registration ---

const HOOK_SCRIPT_REL = "scripts/save-session-facts.sh";
const ASK_HOOK_SCRIPT_REL = "scripts/ask-question-hook.sh";
const PRECOMPACT_HOOK_SCRIPT_REL = "scripts/pre-compact-hook.sh";

/**
 * The Stop hook is registered globally in ~/.claude/settings.json with an absolute
 * path derived from BOT_DIR. A checkout that only exists for the lifetime of one
 * agent run (a linked git worktree, or a copy under the temp dir) would leave a
 * dangling entry behind, so such checkouts never register.
 */
function isEphemeralCheckout(): string | null {
  const botDir = resolve(BOT_DIR);
  const gitPath = `${botDir}/.git`;
  return classifyCheckout({
    botDir,
    tmpDir: resolve(tmpdir()),
    // Lazy: a temporary checkout is refused without ever stat-ing .git, which
    // is what the code this replaced did by returning before it got there.
    gitPathIsFile: () => existsSync(gitPath) && statSync(gitPath).isFile(),
  });
}

type StopHookResult =
  | { status: "registered" }
  | { status: "present" }
  | { status: "skipped"; reason: string }
  | { status: "pruned"; removed: number };

async function setupStopHook(): Promise<StopHookResult> {
  const settingsPath = `${process.env.HOME}/.claude/settings.json`;
  const hookCmd = `${BOT_DIR}/${HOOK_SCRIPT_REL}`;

  let settings: Record<string, any> = {};
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    } catch { /* start fresh */ }
  }

  if (!settings.hooks) settings.hooks = {};
  if (!Array.isArray(settings.hooks.Stop)) settings.hooks.Stop = [];

  // Clear out entries left behind by checkouts that are gone
  const removed = pruneStaleStopHooks(settings.hooks.Stop, `/${HOOK_SCRIPT_REL}`, existsSync);

  const ephemeral = isEphemeralCheckout();
  if (ephemeral) {
    if (removed > 0) {
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
      return { status: "pruned", removed };
    }
    return { status: "skipped", reason: ephemeral };
  }

  // Check if hook already registered
  const alreadyAdded = settings.hooks.Stop.some((entry: any) =>
    Array.isArray(entry.hooks) && entry.hooks.some((h: any) => h.command === hookCmd)
  );
  if (alreadyAdded) {
    if (removed > 0) {
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
      return { status: "pruned", removed };
    }
    return { status: "present" };
  }

  settings.hooks.Stop.push({
    hooks: [{ type: "command", command: hookCmd, timeout: 60 }],
  });

  writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
  return { status: "registered" };
}

/**
 * Register the PreToolUse hook that carries Claude's questions to Telegram.
 *
 * Separate from the Stop hook because it hangs off a different event and
 * carries a matcher: only `AskUserQuestion` should reach it, and a hook that
 * ran on every tool call would add a subprocess to each one.
 *
 * The same ephemeral-checkout rule applies — a registration written from a
 * throwaway worktree outlives it and leaves the user's global settings
 * pointing at a script that is gone.
 */
interface HookCommand {
  type?: string;
  command?: string;
  timeout?: number;
}

interface HookEntry {
  matcher?: string;
  hooks?: HookCommand[];
}

/** Only the part of the settings file this function reads or writes. */
interface ClaudeSettings {
  hooks?: { PreToolUse?: HookEntry[]; PreCompact?: HookEntry[] } & Record<string, unknown>;
  [key: string]: unknown;
}

async function setupAskQuestionHook(): Promise<StopHookResult> {
  const settingsPath = `${process.env.HOME}/.claude/settings.json`;
  const hookCmd = `${BOT_DIR}/${ASK_HOOK_SCRIPT_REL}`;

  let settings: ClaudeSettings = {};
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    } catch { /* start fresh */ }
  }

  if (!settings.hooks) settings.hooks = {};
  if (!Array.isArray(settings.hooks.PreToolUse)) settings.hooks.PreToolUse = [];

  // Registrations left by a checkout that has moved or been reinstalled point
  // at a script that is gone. Left in place they accumulate, and every one of
  // them runs on an AskUserQuestion call: several prompts in Telegram for one
  // question, and several waiters for one answer.
  const removed = pruneStaleStopHooks(settings.hooks.PreToolUse, `/${ASK_HOOK_SCRIPT_REL}`, existsSync);

  // Pruning happens before this gate, deliberately, exactly as the Stop hook
  // does it. A throwaway checkout must not register — but it is often the very
  // run that notices a dead entry, and returning first would leave the user's
  // settings pointing at scripts that are gone.
  const ephemeral = isEphemeralCheckout();
  if (ephemeral) {
    if (removed > 0) {
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
      return { status: "pruned", removed };
    }
    return { status: "skipped", reason: ephemeral };
  }

  const alreadyAdded = settings.hooks.PreToolUse.some((entry) =>
    Array.isArray(entry.hooks) && entry.hooks.some((h) => h.command === hookCmd)
  );
  if (alreadyAdded) {
    if (removed > 0) {
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
      return { status: "pruned", removed };
    }
    return { status: "present" };
  }

  settings.hooks.PreToolUse.push({
    matcher: "AskUserQuestion",
    // 600s is the PreToolUse default and the same wait the permission flow
    // allows. Past it Claude Code proceeds as though no hook had run, so the
    // terminal selector still appears.
    hooks: [{ type: "command", command: hookCmd, timeout: 600 }],
  });

  writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
  return { status: "registered" };
}

/**
 * Register the PreCompact hook.
 *
 * Same shape as the two above, and the same pruning, for the same reason: a
 * checkout that moved leaves a registration pointing at a script that is gone,
 * and every one of them runs on every compaction.
 *
 * `matcher: "auto"` on purpose. A manual `/compact` is the operator deciding to
 * fold, and they can run a summary first if they want one; the case this exists
 * for is the fold nobody asked for.
 */
async function setupPreCompactHook(): Promise<StopHookResult> {
  const settingsPath = `${process.env.HOME}/.claude/settings.json`;
  const hookCmd = `${BOT_DIR}/${PRECOMPACT_HOOK_SCRIPT_REL}`;

  let settings: ClaudeSettings = {};
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    } catch { /* start fresh */ }
  }

  if (!settings.hooks) settings.hooks = {};
  const entries = settings.hooks.PreCompact;
  if (!Array.isArray(entries)) settings.hooks.PreCompact = [];
  const list = settings.hooks.PreCompact as HookEntry[];

  const removed = pruneStaleStopHooks(list, `/${PRECOMPACT_HOOK_SCRIPT_REL}`, existsSync);

  const ephemeral = isEphemeralCheckout();
  if (ephemeral) {
    if (removed > 0) {
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
      return { status: "pruned", removed };
    }
    return { status: "skipped", reason: ephemeral };
  }

  const alreadyAdded = list.some((entry) =>
    Array.isArray(entry.hooks) && entry.hooks.some((h) => h.command === hookCmd)
  );
  if (alreadyAdded) {
    if (removed > 0) {
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
      return { status: "pruned", removed };
    }
    return { status: "present" };
  }

  list.push({
    matcher: "auto",
    hooks: [{ type: "command", command: hookCmd, timeout: 25 }],
  });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
  return { status: "registered" };
}

/** Move Claude Code to its stable update channel, unless a channel is already chosen. */
async function setupStableChannel(): Promise<void> {
  step("Using the stable Claude Code update channel");
  const version = parseClaudeVersion((await run(["claude", "--version"], { silent: true })).output);
  if (!version) {
    console.log(` ${c.yellow("skipped (claude not found)")}`);
    return;
  }
  const settingsPath = `${process.env.HOME}/.claude/settings.json`;
  try {
    const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf-8")) : {};
    if (!useStableChannel(settings, version)) {
      console.log(` ${c.yellow(`kept "${settings.autoUpdatesChannel}"`)}`);
      return;
    }
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
    done();
  } catch (err) {
    console.log(` ${c.yellow(`skipped (${err instanceof Error ? err.message : err})`)}`);
  }
}

// --- Management commands ---

async function dockerStart() {
  step("Starting bot");
  const result = await run(["docker", "compose", "up", "-d"]);
  result.ok ? done() : fail();
}

async function start(dir?: string) {
  // Resolve directory
  let resolvedDir = dir;
  if (!resolvedDir || resolvedDir.startsWith("--")) resolvedDir = ".";
  const projectDir = resolve(resolvedDir);
  if (!existsSync(projectDir)) {
    console.log(c.red(`  Directory not found: ${projectDir}`));
    return;
  }

  console.log(`  ${c.green("Starting Claude Code...")} ${c.dim("(Ctrl+C to stop)")}\n`);
  // Local session: spawn claude directly with CHANNEL_SOURCE=local so channel.ts creates
  // a temporary DB session (summarized and deleted on exit), not a persistent remote session.
  const proc = Bun.spawn(
    ["claude", "--mcp-config", CHANNEL_MCP_CONFIG_PATH, "--dangerously-load-development-channels", "server:helyx-channel"],
    {
      stdout: "inherit", stderr: "inherit", stdin: "inherit", cwd: projectDir,
      env: { ...process.env, CHANNEL_SOURCE: "local", CLAUDE_CODE_ENTRYPOINT: undefined },
    },
  );
  await proc.exited;
}

async function stop() {
  // First kill tmux and clean DB (while postgres is still running)
  await tmuxStop();

  step("Stopping docker");
  const result = await run(["docker", "compose", "down"]);
  result.ok ? done() : fail();
}

/**
 * Regenerate CHANNEL_MCP_CONFIG_PATH from .env, so a rotated TELEGRAM_BOT_TOKEN
 * or changed DATABASE_URL reaches the file run-cli.sh's `--mcp-config` reads —
 * without that, a rebuild after either changed would leave every session's
 * channel authenticating with a stale token until a manual `mcp-register`.
 */
async function syncChannelToken() {
  const envPath = resolve(BOT_DIR, ".env");
  if (!existsSync(envPath)) return;
  const env = Object.fromEntries(
    readFileSync(envPath, "utf8").split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split("=").map((s) => s.trim()))
      .filter((p) => p.length === 2),
  );
  const botToken = env.TELEGRAM_BOT_TOKEN ?? "";
  if (!botToken) return;
  if (!existsSync(CHANNEL_MCP_CONFIG_PATH)) return; // nothing to sync until mcp-register has run once

  await writeChannelMcpConfig(env.DATABASE_URL ?? "", env.OLLAMA_URL ?? "http://localhost:11434", botToken);
  // The bot refuses `/mcp` without the token, and a registration made before
  // that was required does not carry one.
  if (!(await registerHttpMcp(env.PORT ?? "3847", localMcpToken()))) {
    console.log(`  ${c.yellow("warn:")} HTTP MCP server not registered — run ${c.cyan("helyx mcp-register")}`);
  }
  console.log(`  ${c.dim("channel token synced from .env")}`);
}

async function restart() {
  console.log("  Rebuilding and restarting bot...\n");
  const result = await run(["docker", "compose", "up", "-d", "--build", "bot"], { stream: true });
  result.ok ? console.log(`\n  ${c.green("done")}`) : console.log(`\n  ${c.red("failed")}`);
  await syncChannelToken();
}

async function status() {
  const port = process.env.PORT ?? "3847";
  const result = await run(["curl", "-sf", `http://localhost:${port}/health`], { silent: true });

  if (!result.ok) {
    console.log(`\n  ${c.red("Bot is not running")}`);
    return;
  }

  const data = JSON.parse(result.output);
  console.log(`\n  ${c.bold("Bot Status")}`);
  console.log(`  ${"─".repeat(30)}`);
  console.log(`  Status:   ${data.status === "ok" ? c.green("running") : c.red("error")}`);
  console.log(`  Database: ${data.db === "connected" ? c.green("connected") : c.red("disconnected")}`);
  console.log(`  Uptime:   ${formatUptime(data.uptime)}`);
  console.log(`  Sessions: ${data.sessions}`);

  // Docker status
  const docker = await run(["docker", "compose", "ps", "--format", "table {{.Name}}\t{{.Status}}"], { silent: true });
  if (docker.ok) {
    console.log(`\n  ${c.bold("Docker")}`);
    console.log(`  ${docker.output.split("\n").join("\n  ")}`);
  }
}

async function sessions() {
  const port = process.env.PORT ?? "3847";
  const result = await run(["curl", "-sf", `http://localhost:${port}/health`], { silent: true });

  if (!result.ok) {
    console.log(`\n  ${c.red("Bot is not running")}`);
    return;
  }

  // Query sessions via docker exec
  const query = await run([
    "docker", "compose", "exec", "-T", "postgres",
    "psql", "-U", "helyx", "-d", "helyx", "-t", "-A",
    "-c", "SELECT id, name, status, EXTRACT(EPOCH FROM (now() - last_active))::int as ago FROM sessions WHERE name NOT LIKE 'cli-%' ORDER BY id",
  ], { silent: true });

  if (!query.ok) {
    console.log(`\n  ${c.red("Cannot query database")}`);
    return;
  }

  console.log(`\n  ${c.bold("Sessions")}`);
  console.log(`  ${"─".repeat(50)}`);

  for (const line of query.output.split("\n")) {
    if (!line.trim()) continue;
    const [id, name, s, ago] = line.split("|");
    const statusIcon = s === "active" ? c.green("active") : c.yellow("disconnected");
    const agoStr = formatUptime(parseInt(ago));
    console.log(`  ${c.cyan(`#${id}`)} ${name.padEnd(15)} ${statusIcon.padEnd(25)} ${c.dim(agoStr + " ago")}`);
  }
}

async function logs() {
  const proc = Bun.spawn(["docker", "compose", "logs", "bot", "-f", "--tail", "50"], {
    cwd: BOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });
  await proc.exited;
}

async function backup() {
  step("Running database backup");
  const result = await run(["bash", `${BOT_DIR}/scripts/backup-db.sh`]);
  result.ok ? done() : fail();
  if (result.output) console.log(`  ${result.output}`);
}

/** The script asks for confirmation itself, so it needs the terminal. */
async function restore(args: string[]) {
  const files = args.map((a) => (a.startsWith("-") ? a : resolve(process.env.PWD ?? process.cwd(), a)));
  const proc = Bun.spawn(["bash", `${BOT_DIR}/scripts/restore-db.sh`, ...files], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  process.exitCode = await proc.exited;
}

async function cleanup() {
  const dryRun = process.argv.includes("--dry-run");
  console.log(`\n  ${c.bold(dryRun ? "Cleanup (dry run)" : "Cleanup")}`);
  console.log(`  ${"─".repeat(40)}\n`);

  const jobs = [
    { name: "message-queue",    query: dryRun
        ? `SELECT COUNT(*) FROM message_queue WHERE delivered = true AND created_at < now() - interval '24 hours'`
        : `DELETE FROM message_queue WHERE delivered = true AND created_at < now() - interval '24 hours'` },
    { name: "request-logs",     query: dryRun
        ? `SELECT COUNT(*) FROM request_logs WHERE created_at < now() - interval '7 days'`
        : `DELETE FROM request_logs WHERE created_at < now() - interval '7 days'` },
    { name: "api-stats",        query: dryRun
        ? `SELECT COUNT(*) FROM api_request_stats WHERE created_at < now() - interval '30 days'`
        : `DELETE FROM api_request_stats WHERE created_at < now() - interval '30 days'` },
    { name: "orphan-sessions",  query: dryRun
        ? `SELECT COUNT(*) FROM sessions WHERE source != 'remote' AND status IN ('disconnected', 'terminated') AND id != 0`
        : `DELETE FROM sessions WHERE source != 'remote' AND status IN ('disconnected', 'terminated') AND id != 0` },
  ];

  let total = 0;
  for (const job of jobs) {
    const res = await run([
      "docker", "compose", "exec", "-T", "postgres",
      "psql", "-U", "helyx", "-d", "helyx", "-t", "-A", "-c", job.query,
    ], { silent: true });
    const count = parseInt(res.output?.trim() ?? "0") || 0;
    total += count;
    if (count > 0 || dryRun) {
      const label = dryRun ? `${count} would be removed` : `${count} removed`;
      console.log(`  ${count > 0 ? c.yellow("•") : c.dim("•")} ${job.name}: ${label}`);
    }
  }

  console.log(`\n  ${dryRun ? c.yellow(`Dry run: ${total} rows would be removed`) : c.green(`Done: ${total} rows removed`)}\n`);
}

async function prune() {
  console.log(`\n  ${c.bold("Session Cleanup")}`);
  console.log(`  ${"─".repeat(40)}\n`);

  // Show current sessions
  const query = await run([
    "docker", "compose", "exec", "-T", "postgres",
    "psql", "-U", "helyx", "-d", "helyx", "-t", "-A",
    "-c", "SELECT id, name, status, EXTRACT(EPOCH FROM (now() - last_active))::int as ago FROM sessions WHERE id != 0 ORDER BY id",
  ], { silent: true });

  if (!query.ok || !query.output.trim()) {
    console.log(`  No sessions found.`);
    return;
  }

  const sessions: { id: string; name: string; status: string; ago: number }[] = [];
  for (const line of query.output.split("\n")) {
    if (!line.trim()) continue;
    const [id, name, status, ago] = line.split("|");
    sessions.push({ id, name, status, ago: parseInt(ago) });
  }

  console.log(`  Current sessions:\n`);
  for (const s of sessions) {
    const icon = s.status === "active" ? c.green("active") : c.yellow("disconnected");
    const agoStr = formatUptime(s.ago);
    console.log(`  ${c.cyan(`#${s.id}`)} ${s.name.padEnd(15)} ${icon}  ${c.dim(agoStr + " ago")}`);
  }

  // Find stale: inactive > 1 hour, unnamed (cli-*), or duplicates
  const staleIds: string[] = [];
  const seenPaths = new Set<string>();

  // Get project paths
  const pathQuery = await run([
    "docker", "compose", "exec", "-T", "postgres",
    "psql", "-U", "helyx", "-d", "helyx", "-t", "-A",
    "-c", "SELECT id, name, project_path FROM sessions WHERE id != 0 ORDER BY id",
  ], { silent: true });

  const pathMap = new Map<string, string>();
  for (const line of (pathQuery.output ?? "").split("\n")) {
    if (!line.trim()) continue;
    const [id, , path] = line.split("|");
    pathMap.set(id, path ?? "");
  }

  for (const s of sessions) {
    const path = pathMap.get(s.id) ?? "";
    // cli-* unnamed
    if (s.name.startsWith("cli-")) {
      staleIds.push(s.id);
      continue;
    }
    // duplicate project_path
    if (path && seenPaths.has(path)) {
      staleIds.push(s.id);
      continue;
    }
    if (path) seenPaths.add(path);
    // inactive > 2 hours
    if (s.ago > 7200 && s.status !== "active") {
      staleIds.push(s.id);
    }
  }

  if (staleIds.length === 0) {
    console.log(`\n  ${c.green("Nothing to clean.")}`);
    return;
  }

  const staleNames = sessions.filter(s => staleIds.includes(s.id)).map(s => `#${s.id} ${s.name}`);
  console.log(`\n  Will remove ${c.yellow(String(staleIds.length))} sessions:`);
  for (const name of staleNames) {
    console.log(`    ${c.red("×")} ${name}`);
  }

  const confirm = ask("\n  Proceed? (y/n)", "y");
  if (confirm.toLowerCase() !== "y") {
    console.log("  Cancelled.");
    return;
  }

  await run([
    "docker", "compose", "exec", "-T", "postgres",
    "psql", "-U", "helyx", "-d", "helyx", "-t", "-A",
    "-c", `DELETE FROM sessions WHERE id IN (${staleIds.join(",")});
      SELECT setval('sessions_id_seq', GREATEST((SELECT MAX(id) FROM sessions), 1));`,
  ], { silent: true });

  console.log(`\n  ${c.green(`Removed ${staleIds.length} sessions. Sequence reset.`)}`);
}

// --- Tmux management ---

const TMUX_SESSION = "bots";

type Project = { name: string; path: string; autostart: boolean };

/** Run a psql query via docker compose exec, return rows as pipe-separated strings. */
async function dbQuery(sql: string): Promise<{ ok: boolean; rows: string[] }> {
  const result = await run([
    "docker", "compose", "exec", "-T", "postgres",
    "psql", "-U", "helyx", "-d", "helyx", "-t", "-A", "-c", sql,
  ], { silent: true });
  const rows = result.output.split("\n").map(l => l.trim()).filter(Boolean);
  return { ok: result.ok, rows };
}

async function loadProjects(): Promise<Project[]> {
  const { ok, rows } = await dbQuery("SELECT name, path, autostart FROM projects ORDER BY created_at");
  if (!ok || rows.length === 0) return [];
  return rows.map(row => {
    // `path` is split back out rather than taken as the last field: a path may
    // not contain `|`, but the flag is a fixed single character at the end and
    // splitting from both ends is what keeps that assumption local.
    const parts = row.split("|");
    const name = (parts.shift() ?? "").trim();
    const autostart = (parts.pop() ?? "f").trim() === "t";
    return { name, path: parts.join("|").trim(), autostart };
  });
}

/** Single-quote escaping for the values this file interpolates into psql. */
function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Read a `host_state` value, or null when it is absent or unreadable. */
async function hostStateGet(key: string): Promise<string | null> {
  const { ok, rows } = await dbQuery(`SELECT value FROM host_state WHERE key = ${sqlLiteral(key)}`);
  if (!ok || rows.length === 0) return null;
  return rows[0] ?? null;
}

/** Write a `host_state` value. Failure is reported, never thrown at the caller. */
async function hostStateSet(key: string, value: string): Promise<boolean> {
  const { ok } = await dbQuery(
    `INSERT INTO host_state (key, value, updated_at) VALUES (${sqlLiteral(key)}, ${sqlLiteral(value)}, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
  );
  return ok;
}

/**
 * The host's boot id — new after every reboot, stable while it stays up.
 *
 * This is how a cold start is told from a restart; see
 * `sessions/restore-plan.ts`. Unreadable (a non-Linux host, a locked-down
 * /proc) returns null, which that module treats as cold on purpose.
 */
function readBootId(): string | null {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

/** Window names tmux currently has, or null when there is no session to ask. */
async function liveWindowNames(): Promise<string[] | null> {
  const listed = await run(
    ["tmux", "list-windows", "-t", TMUX_SESSION, "-F", "#{window_name}"],
    { silent: true },
  );
  if (!listed.ok) return null;
  return [...parseWindowNames(listed.output)];
}

/**
 * Record what is live, so the next start can bring back exactly this.
 *
 * Taken from tmux rather than from the `sessions` table: rows there go stale
 * in ways tmux cannot — on 2026-09-17 session 3 still read `active` hours
 * after the host it ran on had rebooted.
 *
 * Returns what was recorded, or null when there was no session to ask and
 * nothing was written. The write's own success is returned too: the first
 * version ignored it and printed "recorded for restore" after a failed write,
 * so a restart would quietly restore an older snapshot while the log said
 * otherwise.
 */
async function snapshotLiveWindows(): Promise<{ windows: string[]; stored: boolean } | null> {
  const windows = await liveWindowNames();
  if (windows === null) return null;
  const stored = await hostStateSet(HOST_STATE_SNAPSHOT, encodeSnapshot(windows));
  return { windows, stored };
}

/**
 * Record, after a start, what is running and whether this boot has been started.
 *
 * The judgement is in `decideRecordAfterStart` — a failed cold start must not
 * leave the previous boot's snapshot behind a freshly recorded boot id, and an
 * `--only` start must not consume the boot's cold start. Both were review
 * findings against the first version, and both end with the whole fleet coming
 * back or helyx never starting.
 */
async function recordStartedState(opts: { cold: boolean; only: boolean }): Promise<void> {
  const record = decideRecordAfterStart({
    cold: opts.cold,
    only: opts.only,
    windows: await liveWindowNames(),
  });

  if (record.snapshot !== null) {
    const stored = await hostStateSet(HOST_STATE_SNAPSHOT, encodeSnapshot(record.snapshot));
    if (!stored) console.log(`  ${c.yellow("!")} could not record the session snapshot — the next restart will use an older one`);
  }
  if (record.recordBootId) {
    const bootId = readBootId();
    if (bootId !== null) await hostStateSet(HOST_STATE_BOOT_ID, bootId);
  }
  console.log(`  ${c.dim(`· ${record.reason}`)}`);
}


/**
 * Prefix that puts the tmux server in its own transient scope.
 *
 * Without it the server inherits the cgroup of whoever ran `helyx up` — in
 * practice helyx-admin.service. `systemctl restart helyx-admin` then kills the
 * whole control group, taking every CLI pane with it, and Telegram messages
 * pile up in message_queue with nothing left to consume them.
 */
async function tmuxServerScope(): Promise<string[]> {
  const decision = decideTmuxScope({
    platform: process.platform,
    hasSystemdRun: (await run(["which", "systemd-run"], { silent: true })).ok,
    // The question that decides everything, and the one the old code never
    // asked. See decideTmuxScope for why the unit's own state is the wrong
    // thing to look at.
    hasTmuxServer: (await run(["tmux", "list-sessions"], { silent: true })).ok,
  });

  if (decision.clearUnit) {
    // Reached only when no server is running, so nothing shares this unit and
    // stopping it costs nobody a session. `reset-failed` on its own was the
    // 2026-08-05 bug: it clears a failed unit and ignores an active one.
    await run(["systemctl", "--user", "stop", TMUX_SCOPE_UNIT_FILE], { silent: true });
    await run(["systemctl", "--user", "reset-failed", TMUX_SCOPE_UNIT_FILE], { silent: true });
  }

  return decision.prefix;
}

/** Why a window did not start, or null when it did. */
type WindowError = string | null;

/**
 * Start one window, and say whether it worked.
 *
 * This used to return void and discard every exit code, which is how a restart
 * that created nothing still printed a green tick for each of ten projects. The
 * caller needs the failure more than the console does.
 */
async function startWindow(p: Project, first: boolean, usePanes: boolean, paneCount: number): Promise<WindowError> {
  const wname = windowName(p);
  const cmd = `${BOT_DIR}/scripts/run-cli.sh ${p.path}`;

  if (first) {
    const scope = await tmuxServerScope();
    const created = await run([...scope, "tmux", "new-session", "-d", "-s", TMUX_SESSION, "-n", wname, "-c", p.path]);
    // Without this the rest of the run sends keys into a session that is not
    // there, and every one of those failures is silent too.
    if (!created.ok) return `tmux new-session failed${created.output ? `: ${created.output}` : ""}`;
    // Use window index 0 to avoid race with shell renaming the window title
    const keys = await run(["tmux", "send-keys", "-t", `${TMUX_SESSION}:0`, cmd, "Enter"]);
    if (!keys.ok) return "tmux send-keys failed — window exists but nothing was started in it";
    return null;
  }

  if (usePanes) {
    const direction = paneCount % 2 === 0 ? "-v" : "-h";
    const split = await run(["tmux", "split-window", direction, "-t", TMUX_SESSION, "-c", p.path]);
    if (!split.ok) return `tmux split-window failed${split.output ? `: ${split.output}` : ""}`;
    const keys = await run(["tmux", "send-keys", "-t", TMUX_SESSION, cmd, "Enter"]);
    if (!keys.ok) return "tmux send-keys failed — pane exists but nothing was started in it";
    await run(["tmux", "select-layout", "-t", TMUX_SESSION, "tiled"]);
    return null;
  }

  const created = await run(["tmux", "new-window", "-t", TMUX_SESSION, "-n", wname, "-c", p.path]);
  if (!created.ok) return `tmux new-window failed${created.output ? `: ${created.output}` : ""}`;
  const keys = await run(["tmux", "send-keys", "-t", `${TMUX_SESSION}:${wname}`, cmd, "Enter"]);
  if (!keys.ok) return "tmux send-keys failed — window exists but nothing was started in it";
  return null;
}

/**
 * Ask tmux what is actually there, and judge the run by that.
 *
 * Separate from `tmuxStart` because the judgement is the part worth testing and
 * the two `tmux` calls are the part that cannot be. See `verifyStart`.
 */
async function verifyTmuxStart(
  expected: readonly string[],
  failed: readonly { window: string; error: string }[],
): Promise<{ ok: boolean; problems: string[]; summary: string }> {
  const sessionExists = (await run(["tmux", "has-session", "-t", TMUX_SESSION], { silent: true })).ok;
  const listed = sessionExists
    ? await run(["tmux", "list-windows", "-t", TMUX_SESSION, "-F", "#{window_name}"], { silent: true })
    : { ok: false, output: "" };
  return verifyStart({
    sessionExists,
    windows: parseWindowNames(listed.output),
    failed,
    expected,
  });
}

/** Print the verdict and set the exit code. Returns whether the run was good. */
function reportTmuxStart(verdict: { ok: boolean; problems: string[]; summary: string }): boolean {
  if (verdict.ok) {
    console.log(`\n  ${c.green("Verified:")} ${verdict.summary}`);
    return true;
  }
  console.log(`\n  ${c.red("Start failed — the session half is not up.")}`);
  for (const p of verdict.problems) console.log(`    ${c.red("✗")} ${p}`);
  console.log(`\n  ${c.dim("Runbook: docs/restart-problem.md")}`);
  process.exitCode = 1;
  return false;
}

async function ensureAdminDaemon(): Promise<void> {
  const running = await run(["pgrep", "-f", "admin-daemon.ts"], { silent: true });
  if (running.ok) {
    console.log(`  ${c.dim("·")} admin-daemon — already running`);
    return;
  }
  const logFile = "/tmp/admin-daemon.log";
  Bun.spawn(["bun", resolve(BOT_DIR, "scripts/admin-daemon.ts")], {
    stdout: Bun.file(logFile),
    stderr: Bun.file(logFile),
    stdin: "ignore",
    cwd: BOT_DIR,
  });
  console.log(`  ${c.green("✓")} admin-daemon — started (log: ${logFile})`);
}

/**
 * Start the Anthropic→Ollama proxy, if this host wants one.
 *
 * Gated rather than unconditional: `ensureAdminDaemon` runs on every start and
 * every bounce, and a host with no project bound to the local model gains
 * nothing from a second listener. Off is the default, and off means not one
 * line of this runs.
 */
async function ensureOllamaProxy(): Promise<void> {
  if (!ollamaProxyEnabled(process.env.OLLAMA_PROXY_ENABLED)) return;

  const running = await run(["pgrep", "-f", "ollama-proxy.ts"], { silent: true });
  if (running.ok) {
    console.log(`  ${c.dim("·")} ollama-proxy — already running`);
    return;
  }
  const logFile = "/tmp/ollama-proxy.log";
  Bun.spawn(["bun", resolve(BOT_DIR, "scripts/ollama-proxy.ts")], {
    stdout: Bun.file(logFile),
    stderr: Bun.file(logFile),
    stdin: "ignore",
    cwd: BOT_DIR,
  });
  const port = ollamaProxyPort(process.env.OLLAMA_PROXY_PORT);
  console.log(`  ${c.green("✓")} ollama-proxy — started on 127.0.0.1:${port} (log: ${logFile})`);
}

async function tmuxStart() {
  const exists = await run(["tmux", "has-session", "-t", TMUX_SESSION], { silent: true });

  const projects = await loadProjects();
  if (projects.length === 0) {
    console.log(`\n  ${c.yellow("No projects configured.")}`);
    console.log(`  Add projects first:\n`);
    console.log(`    ${c.cyan("helyx add /path/to/project")}`);
    console.log(`    ${c.cyan("helyx add .")} ${c.dim("(current directory)")}`);
    console.log(`    ${c.cyan("helyx add . --name work-session")} ${c.dim("(custom session name)")}\n`);
    return;
  }

  const usePanes = process.argv.includes("--split") || process.argv.includes("-s");

  const present = projects.filter(p => existsSync(p.path));
  for (const p of projects) {
    if (!existsSync(p.path)) console.log(`  ${c.yellow("SKIP")} ${p.name} — ${p.path} not found`);
  }

  // Which of them this start may bring up. Until flow 067 the answer was "all
  // of them", which is why a reboot handed the operator fifteen sessions and a
  // bounce could not put back the three that had actually been running. See
  // sessions/restore-plan.ts for how the two cases are told apart.
  const only = flagValue(parseFlags(process.argv), "only");
  const decision = only
    ? {
        // `proj_start` on a host with no tmux server takes this path: it wants
        // one project, and used to get `up`, i.e. every project.
        //
        // Matched on the path as well as the name, because they are not the
        // same thing: `helyx add . --name work-session` stores a name that is
        // not the directory's, and the daemon has the path. Name-only matching
        // failed such a project outright — a regression against the old `up`,
        // which at least started it among the rest.
        start: present.filter(p => p.name === only || p.path === only),
        cold: false,
        reason: `--only ${only}`,
      }
    : decideStartSet({
        bootId: readBootId(),
        storedBootId: await hostStateGet(HOST_STATE_BOOT_ID),
        snapshot: decodeSnapshot(await hostStateGet(HOST_STATE_SNAPSHOT)),
        projects: present,
      });

  if (only && decision.start.length === 0) {
    console.log(`\n  ${c.red(`No configured project matching ${only} (by name or path) with an existing directory.`)}`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n  ${c.dim(decision.cold ? "Cold start" : "Restart")}: ${c.dim(decision.reason)}`);
  const wanted = decision.start;

  if (exists.ok) {
    // Session already running — start any missing windows
    console.log(`\n  ${c.bold("Session")} ${c.cyan(TMUX_SESSION)} ${c.dim("already running — starting missing windows...")}\n`);
    // `tmux has-session -t sess:name` resolves the window by prefix, so a project
    // named "goodai" matched the existing "goodai-base" window and was silently
    // never started. Compare against the real window names instead — see
    // sessions/tmux-windows.ts.
    const windowList = await run(
      ["tmux", "list-windows", "-t", TMUX_SESSION, "-F", "#{window_name}"],
      { silent: true },
    );
    const existingWindows = parseWindowNames(windowList.output);
    const { toStart } = partitionByWindow(wanted, existingWindows);
    const startNames = new Set(toStart.map(windowName));

    const failed: { window: string; error: string }[] = [];
    for (const p of wanted) {
      const wname = windowName(p);
      if (!startNames.has(wname)) {
        console.log(`  ${c.dim("·")} ${wname} — already running`);
        continue;
      }
      const error = await startWindow(p, false, false, 0);
      if (error) {
        failed.push({ window: wname, error });
        console.log(`  ${c.red("✗")} ${wname} — ${error}`);
        continue;
      }
      console.log(`  ${c.green("✓")} ${wname} — started`);
    }
    if (toStart.length === 0) {
      console.log(`\n  ${c.dim("All windows already running.")}`);
    }
    const verdict = await verifyTmuxStart(toStart.map(windowName), failed);
    if (reportTmuxStart(verdict)) {
      console.log(`\n  Attach: ${c.cyan(`tmux attach -t ${TMUX_SESSION}`)}`);
    }
    await recordStartedState({ cold: decision.cold, only: only !== undefined });
    await ensureAdminDaemon();
    await ensureOllamaProxy();
    return;
  }

  console.log(`\n  ${c.bold("Starting tmux session")} ${c.cyan(TMUX_SESSION)}${usePanes ? " (split panes)" : ""}\n`);

  let first = true;
  let paneCount = 0;
  const expected: string[] = [];
  const failed: { window: string; error: string }[] = [];
  for (const p of wanted) {
    const wname = windowName(p);
    expected.push(wname);
    const error = await startWindow(p, first, usePanes, paneCount);
    if (error) {
      failed.push({ window: wname, error });
      console.log(`  ${c.red("✗")} ${wname} — ${error}`);
      // The first window carries the session. Once it is gone every later
      // window fails the same way and the log becomes ten copies of one
      // problem, which is what buried the real error last time.
      if (first) {
        console.log(`  ${c.dim("Session was never created — skipping the remaining projects.")}`);
        break;
      }
      first = false;
      paneCount++;
      continue;
    }
    first = false;
    paneCount++;
    console.log(`  ${c.green("✓")} ${wname} — ${p.path}`);
  }

  const verdict = await verifyTmuxStart(expected, failed);
  if (reportTmuxStart(verdict)) {
    console.log(`\n  ${c.green("Done!")} Attach: ${c.cyan(`tmux attach -t ${TMUX_SESSION}`)}`);
    if (usePanes) {
      console.log(`  Navigate: ${c.dim("Ctrl+B,Arrow — switch pane / Ctrl+B,Z — zoom pane")}`);
    } else {
      console.log(`  Navigate: ${c.dim("Ctrl+B,N (next) / Ctrl+B,P (prev) / Ctrl+B,W (list)")}`);
    }
  }

  await recordStartedState({ cold: decision.cold, only: only !== undefined });
  await ensureAdminDaemon();
  await ensureOllamaProxy();

  if (process.argv.includes("--attach") || process.argv.includes("-a")) {
    const proc = Bun.spawn(["tmux", "attach", "-t", TMUX_SESSION], {
      stdout: "inherit", stderr: "inherit", stdin: "inherit",
    });
    await proc.exited;
  }
}

async function tmuxAttach(dir?: string) {
  // Check tmux session is running
  const exists = await run(["tmux", "has-session", "-t", TMUX_SESSION], { silent: true });
  if (!exists.ok) {
    console.log(c.red(`  Tmux session '${TMUX_SESSION}' not running. Start it first: helyx up`));
    return;
  }

  // Resolve directory
  let resolvedDir = dir;
  if (!resolvedDir || resolvedDir.startsWith("--")) resolvedDir = ".";
  const projectDir = resolve(resolvedDir);
  if (!existsSync(projectDir)) {
    console.log(c.red(`  Directory not found: ${projectDir}`));
    return;
  }

  const name = basename(projectDir);
  const wname = windowName({ name, path: projectDir });
  const cmd = `${BOT_DIR}/scripts/run-cli.sh ${projectDir}`;

  // Check if window already exists
  const winExists = await run(["tmux", "has-session", "-t", `${TMUX_SESSION}:${wname}`], { silent: true });
  if (winExists.ok) {
    console.log(`  ${c.yellow(`Window '${wname}' already exists in session '${TMUX_SESSION}'.`)}`);
    if (!process.env.TMUX) {
      const attach = Bun.spawn(["tmux", "attach", "-t", TMUX_SESSION], {
        stdout: "inherit", stderr: "inherit", stdin: "inherit",
      });
      await attach.exited;
    }
    return;
  }

  // Add new window to existing session
  await run(["tmux", "new-window", "-t", TMUX_SESSION, "-n", wname, "-c", projectDir]);
  await run(["tmux", "send-keys", "-t", `${TMUX_SESSION}:${wname}`, cmd, "Enter"]);
  console.log(`  ${c.green("✓")} Added window: ${wname}`);

  // Attach if not inside tmux
  if (!process.env.TMUX) {
    console.log(`  Attaching to ${c.cyan(TMUX_SESSION)}...\n`);
    const attach = Bun.spawn(["tmux", "attach", "-t", `${TMUX_SESSION}:${wname}`], {
      stdout: "inherit", stderr: "inherit", stdin: "inherit",
    });
    await attach.exited;
  } else {
    console.log(`  Switch to window: ${c.cyan(`Ctrl+B, '${wname}'`)}`);
  }
}

async function tmuxStop() {
  // Before the kill, never after. What was live is the only thing that can
  // tell the next start which sessions to bring back, and every step below
  // destroys it: `kill-session` takes the windows, and the UPDATE takes the
  // `sessions` rows. Until flow 067 this ran in the opposite order, so a
  // bounce could only ever restore "all of them".
  step("Recording live sessions");
  const snapshot = await snapshotLiveWindows();
  done();
  if (snapshot === null) {
    console.log(`  ${c.dim("· no tmux session to record — the previous snapshot is kept")}`);
  } else if (!snapshot.stored) {
    // Said out loud rather than logged as success: the restart that follows
    // will restore an older snapshot, and the operator is the only one who can
    // notice that before it happens.
    console.log(`  ${c.yellow(`! ${snapshot.windows.length} window(s) found but the snapshot could not be written — the restart will use an older one`)}`);
  } else {
    console.log(`  ${c.dim(`· ${snapshot.windows.length} window(s) recorded for restore: ${snapshot.windows.join(", ") || "none"}`)}`);
  }

  step("Killing tmux session");
  await run(["tmux", "kill-session", "-t", TMUX_SESSION], { silent: true });
  done();

  step("Cleaning DB sessions");
  await run([
    "docker", "compose", "exec", "-T", "postgres",
    "psql", "-U", "helyx", "-d", "helyx", "-c",
    "DELETE FROM sessions WHERE name LIKE 'cli-%'; UPDATE sessions SET status = 'inactive', lease_owner = NULL, lease_expires_at = NULL WHERE source = 'remote' AND id != 0;",
  ], { silent: true });
  done();

  console.log(`\n  ${c.green("Tmux sessions stopped, standalone untouched.")}`);
  console.log(`  Restart: ${c.cyan("helyx up")}`);
}

async function tmuxAdd(dir?: string) {
  console.log(`\n  ${c.bold("Add project")}\n`);

  // Ask for path interactively if not given
  let resolvedDir = dir;
  if (!resolvedDir || resolvedDir === "--name") {
    resolvedDir = ask("Project path", ".");
  }
  const projectDir = resolve(resolvedDir);
  if (!existsSync(projectDir)) {
    console.log(c.red(`  Directory not found: ${projectDir}`));
    return;
  }

  // Parse --name flag
  const nameIdx = process.argv.indexOf("--name");
  const customName = nameIdx >= 0 ? process.argv[nameIdx + 1] : undefined;
  const name = customName ?? basename(projectDir);

  // Validate name before building SQL (guard against injection via --name flag)
  if (!isValidProjectName(name)) {
    console.log(c.red(`  Invalid project name: ${name}`));
    console.log(c.dim("  Project names may only contain letters, digits, spaces, and: _ - ."));
    process.exit(1);
  }

  // Upsert into DB
  // Single-quote escape is sufficient here because the name is already validated above
  // and projectDir comes from resolve() which produces an absolute POSIX path (no quotes).
  const escapedName = name.replace(/'/g, "''");
  const escapedPath = projectDir.replace(/'/g, "''");
  const { ok } = await dbQuery(
    `INSERT INTO projects (name, path, tmux_session_name) VALUES ('${escapedName}', '${escapedPath}', '${escapedName}')
     ON CONFLICT (path) DO UPDATE SET name = EXCLUDED.name, tmux_session_name = EXCLUDED.name`
  );
  if (!ok) {
    console.log(c.red(`  Failed to save project to DB. Is Docker running?`));
    return;
  }
  console.log(`  ${c.green("✓")} Saved: ${windowName({ name, path: projectDir })}`);
  console.log(`\n  ${c.dim(`Run: helyx up --only ${name} to start it, or start it from Telegram`)}`);
  console.log(`  ${c.dim(`A plain 'helyx up' starts the autostart projects, not this one — see projects.autostart`)}`);
}

async function tmuxRun(dir?: string) {
  // Resolve directory
  let resolvedDir = dir;
  if (!resolvedDir || resolvedDir.startsWith("--")) resolvedDir = ".";
  const projectDir = resolve(resolvedDir);
  if (!existsSync(projectDir)) {
    console.log(c.red(`  Directory not found: ${projectDir}`));
    return;
  }

  console.log(`  ${c.green("Starting Claude Code...")} ${c.dim("(Ctrl+C to stop)")}\n`);
  const proc = Bun.spawn(
    ["bash", `${BOT_DIR}/scripts/run-cli.sh`, projectDir],
    { stdout: "inherit", stderr: "inherit", stdin: "inherit", cwd: projectDir },
  );
  await proc.exited;
}

async function tmuxRemove(name?: string) {
  if (!name) {
    console.log(c.red("  Usage: helyx remove <project-name>"));
    return;
  }

  // Validate name to block SQL injection / LIKE wildcard abuse
  if (!isValidProjectName(name)) {
    console.log(c.red(`  Invalid project name: ${name}`));
    console.log(c.dim("  Project names may only contain letters, digits, spaces, and: _ - ."));
    process.exit(1);
  }

  // Escape single-quotes for the SQL literal, and LIKE metacharacters for the path suffix match.
  const escapedName    = name.replace(/'/g, "''");
  const escapedForLike = name.replace(/[%_\\]/g, "\\$&").replace(/'/g, "''");
  const { ok, rows } = await dbQuery(
    `DELETE FROM projects WHERE name = '${escapedName}' OR path LIKE '%/${escapedForLike}' ESCAPE '\\' RETURNING name`
  );
  if (!ok || rows.length === 0) {
    console.log(`  ${c.yellow(name)} not found in DB.`);
    return;
  }

  console.log(`  ${c.green("Removed:")} ${name}`);
}

async function tmuxList() {
  const projects = await loadProjects();
  console.log(`\n  ${c.bold("Projects")}`);
  console.log(`  ${"─".repeat(50)}`);

  // Check tmux status
  const tmuxRunning = (await run(["tmux", "has-session", "-t", TMUX_SESSION], { silent: true })).ok;

  for (const p of projects) {
    const exists = existsSync(p.path);
    const wname = windowName(p);
    let tmuxStatus = "";
    if (tmuxRunning) {
      const capture = await run(["tmux", "capture-pane", "-t", `${TMUX_SESSION}:${wname}`, "-p"], { silent: true });
      tmuxStatus = capture.ok ? c.green(" [running]") : c.dim(" [no window]");
    }
    const dirStatus = exists ? "" : c.red(" (dir missing)");
    console.log(`  ${exists ? c.green("●") : c.red("●")} ${c.cyan(wname)} — ${p.path}${dirStatus}${tmuxStatus}`);
  }

  if (!tmuxRunning) {
    console.log(`\n  ${c.dim(`tmux not running. Start: helyx up`)}`);
  }
}

async function connect(dir?: string) {
  const projectDir = resolve(dir ?? ".");
  if (!existsSync(projectDir)) {
    console.log(c.red(`  Directory not found: ${projectDir}`));
    return;
  }

  const name = basename(projectDir);
  const useTmux = process.argv.includes("--tmux") || process.argv.includes("-t");

  if (useTmux) {
    // Check if tmux session already exists
    const exists = await run(["tmux", "has-session", "-t", name], { silent: true });
    if (exists.ok) {
      if (process.env.TMUX) {
        console.log(`  tmux session ${c.cyan(name)} already running.`);
        console.log(`  ${c.dim("You're inside tmux. Detach first (Ctrl+B, D), then:")} ${c.cyan(`tmux attach -t ${name}`)}`);
      } else {
        console.log(`  tmux session ${c.cyan(name)} already exists. Attaching...`);
        const proc = Bun.spawn(["tmux", "attach", "-t", name], {
          stdout: "inherit", stderr: "inherit", stdin: "inherit",
        });
        await proc.exited;
      }
      return;
    }

    // Create tmux session with claude
    console.log(`  Starting ${c.cyan(name)} in tmux (full Telegram monitoring)...\n`);
    await run(["tmux", "new-session", "-d", "-s", name, "-c", projectDir]);
    await run(["tmux", "send-keys", "-t", name,
      `claude --mcp-config ${CHANNEL_MCP_CONFIG_PATH} --dangerously-load-development-channels server:helyx-channel`, "Enter"]);

    // Wait for channel confirmation prompt and auto-confirm
    console.log(`  Waiting for Claude to start...`);
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const capture = await run(["tmux", "capture-pane", "-t", name, "-p"], { silent: true });
      if (capture.output.includes("Enter to confirm")) {
        await run(["tmux", "send-keys", "-t", name, "Enter"]);
        console.log(`  ${c.green("Channel confirmed!")}`);
        break;
      }
      if (capture.output.includes("Listening for channel")) {
        console.log(`  ${c.green("Already listening!")}`);
        break;
      }
    }

    console.log(`  ${c.green("Started!")} tmux session: ${c.cyan(name)}`);
    console.log(`  Attach: ${c.dim(`tmux attach -t ${name}`)}`);
    console.log(`  Detach: ${c.dim("Ctrl+B, D")}\n`);
  } else {
    console.log(`  Connecting ${c.cyan(name)} to Telegram bot...`);
    console.log(`  ${c.dim("Tip: use --tmux for full progress monitoring in Telegram")}\n`);
    const proc = Bun.spawn(
      ["claude", "--mcp-config", CHANNEL_MCP_CONFIG_PATH, "--dangerously-load-development-channels", "server:helyx-channel"],
      { cwd: projectDir, stdout: "inherit", stderr: "inherit", stdin: "inherit" },
    );
    await proc.exited;
  }
}

/**
 * Install shared MCP HTTP services (playwright, context7) as systemd user units.
 * These replace per-session stdio forks with a single shared HTTP process.
 *
 * playwright: port 3011, --isolated (separate browser context per session)
 * context7:   port 3010, --transport http (stateless, fully shareable)
 *
 * Registered in ~/.claude.json via `claude mcp add --transport http`.
 * Old stdio entries are removed to avoid duplicate loading.
 */
async function installMcpSharedServices(): Promise<void> {
  const home = process.env.HOME ?? homedir();
  const npx = await run(["which", "npx"], { silent: true });
  const npxBin = npx.output?.trim() || "/usr/bin/npx";
  const nodeDir = dirname(npxBin);

  const systemdDir = `${home}/.config/systemd/user`;
  await run(["mkdir", "-p", systemdDir], { silent: true });

  const playwrightSvc = `[Unit]
Description=Playwright MCP Server (shared HTTP, isolated contexts)
After=network.target

[Service]
Type=simple
ExecStart=${npxBin} @playwright/mcp@latest --port 3011 --isolated
Restart=on-failure
RestartSec=5
Environment=HOME=${home}
Environment=PATH=${nodeDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${home}/.local/bin
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;

  const context7Svc = `[Unit]
Description=Context7 MCP Server (shared HTTP transport)
After=network.target

[Service]
Type=simple
ExecStart=${npxBin} @upstash/context7-mcp --transport http --port 3010
Restart=on-failure
RestartSec=5
Environment=HOME=${home}
Environment=PATH=${nodeDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${home}/.local/bin
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;

  step("Installing shared MCP systemd services (playwright :3011, context7 :3010)");
  await Bun.write(`${systemdDir}/mcp-playwright.service`, playwrightSvc);
  await Bun.write(`${systemdDir}/mcp-context7.service`, context7Svc);
  await run(["systemctl", "--user", "daemon-reload"], { silent: true });
  await run(["systemctl", "--user", "enable", "mcp-playwright", "mcp-context7"], { silent: true });
  await run(["systemctl", "--user", "start", "mcp-playwright", "mcp-context7"], { silent: true });
  done();

  step("Registering shared MCP servers in Claude Code (HTTP)");
  // Remove old stdio entries (from external_plugins or previous installs)
  await run(["claude", "mcp", "remove", "playwright", "-s", "user"], { silent: true });
  await run(["claude", "mcp", "remove", "context7", "-s", "user"], { silent: true });
  // Remove external_plugins .mcp.json to prevent stdio duplication
  const pluginsBase = `${home}/.claude/plugins/marketplaces/claude-plugins-official/external_plugins`;
  for (const plugin of ["playwright", "context7"]) {
    const mcpJson = `${pluginsBase}/${plugin}/.mcp.json`;
    if (existsSync(mcpJson)) {
      await run(["mv", mcpJson, `${mcpJson}.bak`], { silent: true });
    }
  }
  // Register HTTP endpoints
  await run(["claude", "mcp", "add", "--transport", "http", "-s", "user", "playwright", "http://localhost:3011/mcp"]);
  await run(["claude", "mcp", "add", "--transport", "http", "-s", "user", "context7", "http://localhost:3010/mcp"]);
  done();
}

async function mcpRegister() {
  const envPath = `${BOT_DIR}/.env`;
  if (!existsSync(envPath)) {
    console.log(c.red("  .env not found. Run 'bun cli.ts setup' first."));
    return;
  }

  // Read values from .env
  const env = Object.fromEntries(
    (await Bun.file(envPath).text())
      .split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split("=").map((s) => s.trim()))
      .filter((p) => p.length === 2),
  );

  const port = env.PORT ?? "3847";
  const dbUrl = env.DATABASE_URL ?? "";
  const ollamaUrl = env.OLLAMA_URL ?? "http://localhost:11434";
  const botToken = env.TELEGRAM_BOT_TOKEN ?? "";

  step("Removing old MCP registrations");
  // Old global registration — removed on every setup/update so a machine that
  // configured helyx before this file existed does not keep the stray entry
  // (see CHANNEL_MCP_CONFIG_PATH's comment for why global scope is the bug).
  await run(["claude", "mcp", "remove", "helyx-channel", "-s", "user"], { silent: true });
  done();

  step("Registering HTTP MCP server");
  (await registerHttpMcp(port, localMcpToken())) ? done() : fail();

  step("Writing stdio channel adapter config");
  await writeChannelMcpConfig(dbUrl, ollamaUrl, botToken);
  done();

  await installMcpSharedServices();

  step("Adding MCP permissions to Claude settings");
  const claudeSettingsPath = `${process.env.HOME}/.claude/settings.json`;
  try {
    const raw = existsSync(claudeSettingsPath) ? await Bun.file(claudeSettingsPath).text() : "{}";
    const settings = JSON.parse(raw);
    if (!settings.permissions) settings.permissions = {};
    if (!settings.permissions.allow) settings.permissions.allow = [];
    const toAdd = ["mcp__helyx__*", "mcp__helyx-channel__*"];
    for (const perm of toAdd) {
      if (!settings.permissions.allow.includes(perm)) {
        settings.permissions.allow.push(perm);
      }
    }
    await Bun.write(claudeSettingsPath, JSON.stringify(settings, null, 2));
  } catch (err: any) {
    console.warn(`  ${c.yellow("warn:")} could not update Claude settings: ${err?.message}`);
  }
  done();

  await setupStableChannel();

  console.log(`\n  ${c.green("MCP servers registered.")}`);
}

// --- Remote setup ---

async function remote() {
  console.log(`\n  ${c.bold("Remote Client Setup")}`);
  console.log(`  ${c.dim("Connect your laptop to a bot running on a remote server")}`);
  console.log(`  ${"─".repeat(50)}\n`);

  const serverHost = ask("Server hostname or IP");
  if (!serverHost) {
    console.log(c.red("\n  Server address is required."));
    return;
  }

  const serverUser = ask("SSH user", process.env.USER ?? "");
  const botPort = ask("Bot port on server", "3847");
  const dbPort = ask("PostgreSQL port on server", "5433");
  const botToken = ask("Telegram Bot Token (same as on server)");
  const mcpToken = ask("Helyx MCP token (on the server: cat ~/.claude/helyx-hook-token)");
  const botPath = ask("Path to helyx on server", "/home/" + serverUser + "/bots/helyx");

  // Method choice
  const methodIdx = askChoice("Connection method:", [
    "SSH tunnel (full features — channel notifications, memory, reply)",
    "HTTP only (simple — no channel notifications, use MCP tools manually)",
  ]);

  if (methodIdx === 0) {
    // SSH tunnel method
    console.log(`\n  ${c.bold("Step 1:")} Start SSH tunnel (run in a separate terminal):\n`);
    console.log(`  ${c.cyan(`ssh -L ${botPort}:localhost:${botPort} -L ${dbPort}:localhost:${dbPort} ${serverUser}@${serverHost}`)}\n`);

    console.log(`  ${c.bold("Step 2:")} Register MCP servers (run now):\n`);

    const registerNow = ask("Register MCP servers now? (y/n)", "y");
    if (registerNow.toLowerCase() === "y") {
      step("Removing old MCP registrations");
      await run(["claude", "mcp", "remove", "helyx-channel", "-s", "user"], { silent: true });
      done();

      step("Registering HTTP MCP server");
      (await registerHttpMcp(botPort, mcpToken || null)) ? done() : fail();

      step("Registering stdio channel adapter");
      const channelConfig = JSON.stringify({
        type: "stdio",
        command: "bun",
        args: [`${botPath}/channel.ts`],
        env: {
          DATABASE_URL: `postgres://helyx:helyx_secret@localhost:${dbPort}/helyx`,
          OLLAMA_URL: `http://localhost:11434`,
          TELEGRAM_BOT_TOKEN: botToken,
        },
      });
      await run(["claude", "mcp", "add-json", "-s", "user", "helyx-channel", channelConfig]);
      done();

      console.log(`\n  ${c.yellow("Important:")} channel.ts runs locally but connects to server DB via tunnel.`);
      console.log(`  Make sure ${c.cyan("bun")} and ${c.cyan(botPath + "/channel.ts")} exist on this machine.`);
      console.log(`  If not, clone the repo locally too.\n`);
    }

    console.log(`  ${c.bold("Step 3:")} Connect a project:\n`);
    console.log(`  ${c.cyan("cd your-project")}`);
    console.log(`  ${c.cyan("claude --dangerously-load-development-channels server:helyx-channel")}\n`);

  } else {
    // HTTP-only method
    console.log(`\n  ${c.bold("Step 1:")} Ensure bot port is accessible from your network.`);
    console.log(`  ${c.dim("Option A: SSH tunnel —")} ${c.cyan(`ssh -L ${botPort}:localhost:${botPort} ${serverUser}@${serverHost}`)}`);
    console.log(`  ${c.dim("Option B: Open port —")} expose port ${botPort} on server (less secure)\n`);

    const registerNow = ask("Register HTTP MCP server now? (y/n)", "y");
    if (registerNow.toLowerCase() === "y") {
      step("Registering HTTP MCP server");
      (await registerHttpMcp(botPort, mcpToken || null)) ? done() : fail();
    }

    console.log(`\n  ${c.bold("Step 2:")} Use Claude Code with MCP tools (no channel needed):\n`);
    console.log(`  ${c.cyan("cd your-project")}`);
    console.log(`  ${c.cyan("claude")}\n`);
    console.log(`  Available tools: ${c.dim("reply, remember, recall, list_sessions, set_session_name, ...")}`);
    console.log(`  ${c.yellow("Note:")} No channel notifications — Telegram messages won't auto-push to CLI.`);
    console.log(`  Use ${c.cyan("reply")} tool to send messages back to Telegram.\n`);
  }

  console.log(`  ${c.green("Setup complete!")}`);
}

// --- Internal: disconnect session by project path ---

async function internalDisconnect() {
  const args = process.argv.slice(3);
  const get = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const projectPath = get("--path");
  if (!projectPath) return;

  const port = process.env.PORT ?? "3847";
  try {
    await fetch(`http://localhost:${port}/api/sessions/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectPath }),
    });
  } catch { /* bot may be unavailable, ignore */ }
}

// --- Internal: register session via HTTP (runs inside container where localhost=127.0.0.1) ---

async function internalRegister() {
  const args = process.argv.slice(3);
  const get = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const projectPath = get("--path");
  const name = get("--name");

  if (!projectPath) { console.error("_register: --path required"); process.exit(1); }

  const port = process.env.PORT ?? "3847";
  try {
    const res = await fetch(`http://localhost:${port}/api/sessions/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectPath, cliType: "claude", cliConfig: {}, name }),
    });
    const data = await res.json() as { ok?: boolean; sessionId?: number; name?: string; error?: string };
    if (res.ok) {
      console.log(`  ${c.green("✓")} ${data.name ?? name ?? projectPath} — session #${data.sessionId}`);
    } else {
      console.error(`  ${c.red("Registration failed:")} ${data.error ?? res.status}`);
      process.exit(1);
    }
  } catch (err: unknown) {
    console.error(`  ${c.red("Bot API unreachable:")} ${(err as Error).message}`);
    process.exit(1);
  }
}

// --- Utilities ---

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
}

function help() {
  console.log(`
  ${c.bold("Helyx CLI")}

  ${c.bold("Usage:")} bun cli.ts <command>

  ${c.bold("Setup:")}
    setup           Interactive installation wizard (server)
                --profile minimal|local|full   pick defaults; also makes the
                                               run unattended (no prompts)
                --bot-token --allowed-users --provider --api-key --model
                --transport --webhook-url --webhook-secret --groq-key
                --tts --model-preset --use-ollama --dashboard/--no-dashboard
                --deploy --db-password --port
                --force   overwrite an existing .env (kept as .env.bak)
                --start   start Docker services after an unattended run
    remote          Connect laptop to a remote bot server
    mcp-register    Re-register MCP servers in Claude Code

  ${c.bold("Bot (Docker service):")}
    bot-start       Start bot (docker compose up -d)
    bot-stop        Stop bot + all tmux sessions
    bot-restart     Rebuild and restart bot container
    bot-status      Show bot health and stats
    bot-logs        Show bot logs (follow mode)
    full-restart    Rebuild bot container, bounce sessions, restart admin daemon

  ${c.bold("Tmux (project workspaces):")}
    up [-a] [-s]    Start sessions in tmux (-a attach, -s split panes).
                    After a reboot: the autostart projects only. Otherwise:
                    whatever was live at the last teardown. Restore is per
                    window, so -s (one window, many panes) restores only the
                    project the window is named after.
    up --only <name|path>  Start that one project and nothing else. Does not
                    count as this boot's start, so the autostart set still
                    comes up on the next plain up.
    down            Stop all tmux sessions + clean DB (records what was live)
    bounce [-a] [-s] Restart tmux (down + up) — restores what was live
    ps              List configured projects and status
    add [dir]       Add project (saves to config + registers in bot DB)
    run [dir]       Launch project in current terminal (full monitoring)
    attach [dir]    Add project window to running tmux session
    remove <name>   Remove project from tmux config

  ${c.bold("Session (Claude Code):")}
    open [dir]           Launch Claude Code locally (temp session)
    connect [dir]        Start session (default: current dir)
    connect [dir] --tmux Start in standalone tmux (not managed)

  ${c.bold("Data:")}
    sessions        List active sessions
    prune           Remove stale/duplicate sessions (interactive)
    backup          Run database backup
    restore <file>  Replace the database with a backup
    cleanup [--dry-run]   Clean old queue, logs, stats
`);
}

// --- Main ---

// Run from inside a session, this would reach a tmux server started below, and
// with it every window opened by hand (see scripts/lib/helyx-session.sh).
delete process.env.CHANNEL_SOURCE;

const command = process.argv[2];

switch (command) {
  case "setup":       await setup(); break;
  case "remote":      await remote(); break;
  // Bot (Docker service)
  case "bot-start":   await dockerStart(); break;
  case "bot-stop":    await stop(); break;
  case "bot-restart": await restart(); break;
  case "bot-status":  await status(); break;
  case "bot-logs":    await logs(); break;
  // Session (Claude Code)
  case "open":        await start(process.argv[3]); break;
  case "connect":     await connect(process.argv[3]); break;
  // Data
  case "sessions":    await sessions(); break;
  case "backup":      await backup(); break;
  case "restore":     await restore(process.argv.slice(3)); break;
  case "prune":       await prune(); break;
  case "cleanup":     await cleanup(); break;
  // Setup
  case "mcp-register": await mcpRegister(); break;
  // Tmux
  case "up":          await tmuxStart(); break;
  case "down":        await tmuxStop(); break;
  case "bounce": {
    // A2 (docs/requirements/keryx-adoption-2026-08-12) — CLAUDE.md names this
    // exact branch as the one path that bypassed `utils/restart-lease.ts`:
    // "That lease does not cover `bun cli.ts bounce` run directly on the
    // host." Running it from a terminal while a Telegram-triggered `bounce`,
    // `host_restart` or `full_restart` is in flight raced the same
    // `tmux kill-session` sequence the lease exists to keep to one at a time.
    //
    // `HELYX_RESTART_LEASE_HELD=1` is how those three tell this branch "I
    // already hold the lease, this is a sub-step of my own restart" —
    // `scripts/restart-host.ts` and `scripts/admin-daemon.ts`'s `full_restart`
    // both set it when they shell out to `bun cli.ts bounce` themselves.
    // Without the flag, this run is unmediated: nobody upstream took the
    // lease on its behalf, so it takes its own or refuses rather than racing
    // whoever already holds it.
    const heldByCaller = process.env.HELYX_RESTART_LEASE_HELD === "1";
    const lease = heldByCaller ? { ok: true as const, broke: null } : takeRestartLease("cli:bounce");
    if (!lease.ok) {
      console.error(`❌ ${heldMessage(lease.held)}`);
      process.exitCode = 1;
      break;
    }
    try {
      // Before the sessions go down: they read these registrations on start,
      // and Telegram's full restart reaches the host through this branch only.
      await syncChannelToken().catch((err) => console.error(`  MCP sync skipped: ${err}`));
      await tmuxStop();
      // Wait for the tmux session to fully terminate before starting
      for (let i = 0; i < 10; i++) {
        const exists = await run(["tmux", "has-session", "-t", TMUX_SESSION], { silent: true });
        if (!exists.ok) break;
        await Bun.sleep(500);
      }
      await tmuxStart();
    } finally {
      if (!heldByCaller) releaseRestartLease();
    }
    break;
  }
  case "full-restart": {
    // CLI-level equivalent of admin-daemon.ts's `full_restart`: rebuild the
    // bot container, then bounce the sessions, so a code change reaches both
    // halves from one command. `restart` alone only does the container half
    // and `bounce` alone only does the session half — CLAUDE.md's own warning
    // is that neither one is "ship new code everywhere" by itself.
    const heldByCaller = process.env.HELYX_RESTART_LEASE_HELD === "1";
    const lease = heldByCaller ? { ok: true as const, broke: null } : takeRestartLease("cli:full-restart");
    if (!lease.ok) {
      console.error(`❌ ${heldMessage(lease.held)}`);
      process.exitCode = 1;
      break;
    }
    try {
      console.log("  Rebuilding bot container...\n");
      const build = await run(["docker", "compose", "up", "-d", "--build", "bot"], { stream: true });
      if (!build.ok) {
        console.log(`\n  ${c.red("build failed")} — sessions left untouched\n`);
        process.exitCode = 1;
        break;
      }
      await syncChannelToken();
      console.log(`\n  ${c.green("done")}\n`);

      console.log("  Bouncing sessions...\n");
      await tmuxStop();
      for (let i = 0; i < 10; i++) {
        const exists = await run(["tmux", "has-session", "-t", TMUX_SESSION], { silent: true });
        if (!exists.ok) break;
        await Bun.sleep(500);
      }
      await tmuxStart();

      // The supervisor lives in the admin daemon, and tmuxStart() leaves a
      // running daemon alone. Last, because nothing here depends on it.
      const daemon = await run(["bun", resolve(BOT_DIR, "scripts/restart-admin-daemon.ts")], { silent: true });
      console.log(`  ${daemon.ok ? c.green("✓") : c.red("✗")} ${daemon.output.trim()}`);
      if (!daemon.ok) process.exitCode = 1;
    } finally {
      if (!heldByCaller) releaseRestartLease();
    }
    break;
  }
  case "ps":          await tmuxList(); break;
  case "add":         await tmuxAdd(process.argv[3]); break;
  case "run":         await tmuxRun(process.argv[3]); break;
  case "attach":      await tmuxAttach(process.argv[3]); break;
  case "remove":      await tmuxRemove(process.argv[3]); break;
  case "_register":    await internalRegister(); break;
  case "_disconnect":  await internalDisconnect(); break;
  // Legacy aliases (kept for backwards compat, not shown in help)
  case "start":       await start(process.argv[3]); break;
  case "docker-start": await dockerStart(); break;
  case "stop":        await stop(); break;
  case "restart":     await restart(); break;
  case "status":      await status(); break;
  case "logs":        await logs(); break;
  default:             help(); break;
}
