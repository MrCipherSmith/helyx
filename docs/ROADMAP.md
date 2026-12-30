# Helyx — Roadmap

## How to Use This Document

- **Update status** when a feature is implemented or a decision is made
- **Add new planned items** when PRDs are created
- **Status key:**
  - ✅ Done — completed and released
  - 🚧 In Progress — on a feature branch or explicitly WIP
  - 📋 Planned — has a PRD, ready to implement
  - 💡 Idea — no PRD yet, but identified as valuable

---

## ✅ Implemented

Releases after v1.54.0 are described in [CHANGELOG.md](../CHANGELOG.md) and in [release notes](release/).

### v1.54.0 — Distribution Fixes & a Clean Dashboard Lint

- **The installer stopped shipping a three-month-old checkout** — `install.sh` resolves its version from the GitHub API's `releases/latest`, and releases had stopped at v1.47.0 on 2 May while six tags shipped past it. Every `curl … | bash` from the README cloned v1.47.0 and then pulled the `:latest` image built from v1.53.0: current image, May sources, May `docker-compose.yml`. Releases now exist for v1.48.0, v1.49.0, v1.52.0 and v1.53.0, so the API answers with the tag that was actually released
- **The pulled image is found wherever the install lands** — the `bot` service had no `image:` key, so Compose derived the name from the project, which is the install directory. The default `~/helyx` produces `helyx-bot` and matches what `install.sh` tags; `HELYX_DIR=~/my-bot`, which the README documents, produces `my-bot-bot` and silently discards the 1.3 GB just downloaded in favour of a local build. The service now names its image, overridable via `HELYX_IMAGE` (`c1f8c0b`)
- **Dashboard lint is clean** — the 36 errors held back in v1.53.0 are fixed rather than silenced: `Date.now()` out of render behind a `useNow` hook (three sites), the latest-ref write moved into an effect, four fetch effects moved off synchronous setState and given a `cancelled` guard that also closes a stale-response overwrite, and 18 `any` replaced by real types. `main.tsx` no longer defines the component it mounts, which restores fast refresh. Both apps were driven end to end in a browser against the live API — the dashboard across all nine routes, the Mini App across every tab. Health score 37 → 57, findings 301 → 265 (`f8a2868`)
- **The changelog covers the last seven releases again** — it had stopped at v1.46.0 while README's "Recent Changes" pointed readers straight at it (`6806c66`)
- **Known-stale roadmap entry removed** — the Planned item claiming `.github/workflows/e2e.yml` was committed and waiting on three GitHub secrets described a file deleted in `5bab380`; the repository has `build.yml` and `publish.yml` and nowhere to put those secrets

### v1.53.0 — Session Survival, Honest Quality Gate & Lint

- **tmux survives an admin-daemon restart** — the tmux server starts in its own transient systemd scope instead of inheriting the service cgroup, where systemd's control-group kill took every CLI pane down with the daemon and left Telegram messages piling up in `message_queue` with no consumer (`0abfe8d`)
- **`helyx up` matches window names exactly** — the prefix-resolving `has-session -t sess:name` matched `goodai` against the existing `goodai-base` window, so that project was never started; `helyx up` also moved from `ExecStartPre` to `ExecStartPost`, since running it first spawned a second admin-daemon before systemd started its own. The stuck-queue restart button now gets `projectId` rather than `sessionId` — `enqueueRestart` threw "project not found" on every click (`0abfe8d`)
- **eslint actually runs** — health had listed eslint as a required source and reported it "skipped": there was no config and no lint script, so score 87 rested on complexity alone. Flat config with js + typescript-eslint recommended; errors outside `dashboard/` went 57 → 0. Two defects surfaced by the pass are fixed: `supervisor.ts` captured the tmux pane in `checkStuckQueue` and never put it in the alert, and `channel/status.ts` matched `[·●⏳🔄⎿]` without the `u` flag, so the surrogate-pair emoji matched half-characters (`ef77907`)
- **Tests and coverage feed the gate** — health was reading two of six configured sources; a project with 284 passing tests scored as though it had none. `keryx test run` normalizes the project's own runner (the built-in fallback would have pulled in the Playwright e2e suite), and `scripts/coverage-summary.ts` bridges Bun's output to the Istanbul summary health reads. First honest reading: 15.71% line coverage against a soft floor of 60 — a warn, and it should be. Baseline re-recorded, since the old one was taken while four sources were silent (`ff66cb3`)
- **`registerTools` split by tool family** — a single ~750-line function, cyclomatic 145, the most complex thing in the codebase. Case bodies move verbatim into `handleTelegramTool`, `handleMemoryTool`, `handleSkillTool` and `handleCuratorTool`, each returning `null` for a name it does not own so the dispatcher can chain them; `TOOL_DEFINITIONS` becomes a module constant instead of being rebuilt on every ListTools request. `channel/tools.ts` drops 145 → 80 (`9d55f87`)
- **Metaproject re-initialized on keryx 345eaa5** — modules 8 → 9 with `security` joining (advisory mode; the pre-push guard warns and never blocks). `keryx update` could not have added it: its backfill is written for the `tasks` module only, so a workspace initialized before `security` existed would have skipped it silently, forever (`3bc26bc`)

### v1.52.0 — Per-Project Providers, Verbatim Replies & Spoken Recap

- **Per-project provider & model switching** — `/providers` registers an Anthropic-compatible endpoint (GLM / Kimi / DeepSeek / OpenRouter presets, or Custom); `/projects` → ⚙️ picks provider, then model, and restarts that project. A project with nothing configured behaves exactly as it did before the feature existed. (`3e110c2`, `e672a6e`; see `docs/providers.md`)
- **Security-critical launch fix** — `run-cli.sh` unsets `ANTHROPIC_API_KEY` before launching a third-party provider. helyx `.env` sets that key and `run-cli.sh` loads it with "only if unset" semantics, so without the unset a project `.env` cannot override it and the real Anthropic key is sent to the third-party endpoint (spec task T-LAUNCH-2)
- **Live model lists** — providers are asked for their own model list (`61b826c`), refreshed on demand (`6f463a5`), and the Anthropic default list is refreshed from the Claude session (`d70925f`); a ~320-model OpenRouter list no longer bursts Telegram's 4096-char limit — the list is truncated and sorted free-models-first (`c309ec0`)
- **Verbatim replies + separate spoken recap** — the Telegram message is the model's text unchanged; a summarized recap (≥ 200 prose chars) is generated only for voice and collapsed behind a show-more blockquote (`57a1ded`, `97e7644`)
- **Guard no longer eats the question** — when the response guard gives up on a turn, the unanswered question is put back in the queue instead of dropped (`d0bd9fa`)
- **A slash command no longer strands a pending step** — issuing a command mid-flow cancels the input step that was waiting; pending scopes moved from chat-level to `chat_id:thread_id` so forum topics stop interfering with each other (`aac61c1`)
- **Fixes** — OpenRouter preset pointed at the wrong protocol (`4838ac8`); `/providers` and `/projects` registered for group chats (`b2d4a12`); the Stop hook is no longer registered from ephemeral checkouts (`45341f7`)

### v1.51.0 — Deployment Simplification

- **Deployment profiles** — `HELYX_PROFILE` = `minimal` | `local` | `full`; the `minimal` wizard asks five questions instead of roughly fifteen (`8962a42`)
- **Dashboard gated at build time and runtime** — `ENABLE_DASHBOARD`; the default is deliberately asymmetric, so an `.env` written before the flag keeps its dashboard and only a fresh install writes `false` (`24cea17`)
- **Image layering fixed** — a single `chown -R` was creating a 905 MB layer; image went 3.13 GB → 1.27 GB. The dashboard's real cost turned out to be build *memory*, not bytes: a dashboard-off build completes under a 256 MB / 2 CPU builder where the full build OOM'd at 512 MB
- **Unattended install path** — `helyx setup --profile=minimal … < /dev/null` completes with stdin closed; setup refuses to overwrite a live `.env` without `--force` and never touches running services unattended (defect PRD P6, found the hard way)
- **Prebuilt images on GHCR** — `.github/workflows/publish.yml` publishes them and `install.sh` pulls instead of building locally (`aa33276`)
- **Package status sweep** — five requirement packages that had shipped more than they claimed were re-verified against the code and restated (`3eba60d`); the one deviation found — tmux log path hardcoded instead of derived from `BOT_DIR` (REQ-2.8) — was fixed (`1581942`)

### v1.50.0 — Session Stability Reform & Context Injection

- **Session Context Injection** — on CLI restart, first delivered message includes prior context block (LLM summary → raw messages fallback); guard key `sessionId:clientId` resets on every new Claude Code process; fail-open (DB errors are logged and skipped)
- **Restart Control Reform** — `checkHungSessions` and `checkStuckQueue` no longer auto-restart; both use unified dedup key `session_problem:<project>`; alerts include pane tail and spinner detection
- **`enqueueRestart()`** — single idempotent entry point for all `proj_start` commands; double-press returns "⏳ уже в очереди"
- **`forwardStuckMessages`** — callable per-project from supervisor-actions callback `sup:force_deliver`
- **Alert auto-resolution** — alert message edited to ✅ after two consecutive clean ticks (60 s); inline keyboard cleared automatically
- **`run-cli.sh` restart cap** — escalates to Telegram after `MAX_RESTARTS_IN_WINDOW` (default 10) restarts in `RESTART_WINDOW_SECONDS` (default 300 s); writes marker file + exits loop
- **tmux Audit Daemon** (`scripts/tmux-session-logger.ts`) — structured JSONL log of all session/window lifecycle events; periodic snapshots; `--query` CLI for post-mortem; started by `admin-daemon`

### v1.49.0 — Supervisor Overhaul

- **Smart status broadcast** — edits message in-place (silent) when healthy; delete+send (notification) only when stuck queue or 🔴 docker container detected
- **Stuck queue auto-recovery** — `checkStuckQueue` now triggers `proj_start` automatically before alerting user; manual buttons appear only if auto-recovery fails
- **`/supervisor` command** — on-demand status from anywhere, not just the supervisor topic
- **Acknowledge button** — "🔕 Тишина 30м" on all alerts; stores ack in `admin_commands`, supervisor checks DB each loop and stays silent during the window
- **Escalation improvement** — after 30 min of repeated failures: kills hung channel processes (`pkill bun channel.ts`) before `proj_start`; adds "🚀 Bounce бот" button on failure

### v1.48.0 — Status Intelligence + Photo Tool

- **`send_photo` MCP tool** — new tool on both stdio and HTTP transports; supports public URL and local file via multipart upload; forum topic routing in stdio transport
- **Smart response guard** — 3-state Claude activity detection: silent re-arm (< 90s), soft note (long thinking), alert + delete status (stuck); replaces single generic "no reply" message
- **Status heartbeat (15s)** — single 15s interval replaces separate 1s spinner and 10s pane timers; each new user request starts with a clean status message (delete → send instead of edit-in-place)

### v1.47.0 — Public Release

- **Public release** — repository open-sourced; personal references scrubbed from code, changelog, and UI strings; `/quickstart` translated to English
- **`recall()` graceful Ollama degradation** — `embedSafe()` returns null instead of throwing; recall falls back to recency sort when Ollama is unreachable; `remember()` proceeds without embedding (no data loss)
- **`isAdmin()` fail-closed** — `/system` and admin callbacks deny access when `TELEGRAM_CHAT_ID` is not configured (was fail-open)
- **`admin-daemon` sequential command processing** — LIMIT 1 with `FOR UPDATE SKIP LOCKED` instead of concurrent `setImmediate` dispatch; eliminates out-of-order execution
- **`setMyCommands` in both webhook and polling modes** — previously only registered bot commands in webhook path
- **Menu dispatch errors surfaced** — try/catch in `dispatch()` sends `⚠️ /cmd failed: reason` instead of silent drop
- **Bounce path uses portable bun binary** — `Bun.which("bun") ?? process.execPath` replaces hardcoded `/home/user/.bun/bin/bun`
- **Generated developer docs** (`docs/dev/`) — onboarding, architecture, modules, API reference, data models via autodoc pipeline
- **Release materials** (`docs/release/v1.47.0/`) — press releases, developer and user descriptions, platform posts (EN + RU)

### v1.46.0

- **`/model` — live model list from Anthropic API** — fetches `GET /v1/models` and shows actual available models as inline buttons; current model marked ✅; graceful fallback to curated list when API key missing

### v1.36.0

#### `/menu` — Two-Level Inline Command Navigator
- Replaces flat 40-item command list with grouped inline panel: 8 category buttons (Session, Memory, Projects, System, Stats, Tools, Codex, Forum) → commands within category → tap to run
- Admin-only groups hidden from non-admin users; topic-only and DM-only commands scoped correctly
- Telegram autocomplete trimmed to 12 most-used commands; everything else via `/menu`

#### `/system` — Admin Control Panel
- Inline panel: ▶️ Start / 🛑 Stop tmux sessions, 🔄 Bounce (full restart), 🐳 Restart bot container, ⚡ Kill channels
- Admin-only (`TELEGRAM_CHAT_ID` guard — fail-closed)
- `admin-daemon` new commands: `bounce` (runs `helyx bounce` detached), `channel_kill` (`pkill -f "bun.*channel.ts"`)

### v1.33.0 – v1.35.0 — Skills Toolkit (3 Phases)

#### Phase A — Inline Shell Expansion (v1.33.0)
- `!\`cmd\`` tokens in SKILL.md bodies resolve to shell output at load time via `utils/skill-preprocessor.ts`
- Sandbox: explicit env allowlist (PATH/HOME/LANG only — no secret leakage), 5 s timeout, SIGTERM → SIGKILL, 4096-char cap
- New MCP tool: `skill_view` — loads skill with expansion (both transports)
- New table: `skill_preprocess_log` (v23); new env: `HELYX_SHELL_TIMEOUT_MS`, `HELYX_SHELL_OUTPUT_CAP`

#### Phase C — Autonomous Skill Creator (v1.34.0)
- After multi-step success, agent distills workflow to SKILL.md via aux-LLM (DeepSeek / Ollama / OpenRouter)
- Telegram approval gate: `[Save] / [Reject] / [Edit name…]` inline buttons; on Save → materialized to `~/.claude/skills/agent-created/<name>/SKILL.md`
- New MCP tools: `propose_skill`, `save_skill`, `list_agent_skills`
- New tables: `agent_created_skills` (v24), `aux_llm_invocations` (v25)
- New modules: `utils/skill-distiller.ts`, `utils/aux-llm-client.ts`, `utils/skill-approval.ts`
- New env: `HELYX_AUX_LLM_PROVIDER`, `HELYX_AUX_LLM_MODEL`, `DEEPSEEK_API_KEY`

#### Phase B — Skill Curator (v1.35.0)
- Weekly cron (`HELYX_CURATOR_CRON`, default Sundays 03:00 UTC) reviews `agent_created_skills`
- Auto-pins frequently-used (use_count > 10 in 14 days), auto-archives stale (> 90 days idle)
- Queues consolidate/patch proposals for human approval (`[Approve] / [Skip]`, 24 h expiry)
- New tables: `curator_runs` (v26), `curator_pending_actions` (v27)
- New module: `utils/curator.ts`; new prompt: `prompts/skill-curation.md`
- New env: `HELYX_CURATOR_CRON`, `HELYX_CURATOR_PAUSED`, `HELYX_CURATOR_ARCHIVE_DAYS`, `HELYX_CURATOR_PIN_USE_COUNT`

### v1.32.6

#### TTS Chain Simplification — Remove kesha-voice-kit
- kesha-voice-kit removed; Docker image drops ~1 GB (990 MB models + 24 MB binary + espeak-ng)
- **TTS chain (auto):** Russian: Yandex → Piper → Groq; English: Piper → Kokoro → Groq
- **ASR chain:** Groq → local Whisper HTTP fallback
- Kokoro-82M (local ONNX, English) added as second-tier English TTS
- Setup wizard updated: Piper voice catalog with 6 voices (EN/RU/DE/ES/FR), multi-select checkboxes, optional download during setup; Kokoro precision/voice selection

### v1.28.0 – v1.31.0 — Supervisor + Admin Daemon

#### Supervisor (`scripts/supervisor.ts`) — v1.28.0
- 5 independent monitoring loops (all with in-flight guards to prevent overlap):
  - **Session watchdog**: stale heartbeat (> 2 min) triggers `proj_start` auto-recovery
  - **Queue watchdog**: stuck messages (> 5 min) → inline alert (🔄 Restart / ✅ Ignore)
  - **Voice cleanup**: stale `voice_status_messages` (> 3 min) edited to "bot restarted" notice
  - **Status broadcast**: 5-minute status summary to `SUPERVISOR_TOPIC_ID`
  - **Idle auto-compact**: sessions idle > `IDLE_COMPACT_MIN` min with ≥10 messages trigger `forceSummarize` (v1.30.0)
- LLM diagnosis via Ollama for each incident (best-effort, 10 s timeout) — v1.29.0
- Recovery verification: polls `active_status_messages` 60 s after `proj_start`, sends ✅ or ⛔ result
- Any message in supervisor topic returns live status + LLM assessment — v1.29.0

#### Security + Concurrency Review — v1.31.0
- `handleMonitorCallback`: `TELEGRAM_CHAT_ID` guard before queuing Docker/daemon restarts
- `scan_project_knowledge` MCP tool: path traversal prevention (validates target within `HOST_PROJECTS_DIR`)
- `helyx add/remove`: allowlist regex + LIKE wildcard escaping
- `admin-daemon` startup: resets `processing` rows stuck from a crash
- `tgPost` 429-retry: fresh `AbortSignal.timeout` per retry (was reusing elapsed signal)
- `writeProcessHealth`: in-flight guard + `timeout 10 docker ps` to prevent pool starvation

### v1.24.0 – v1.27.0 — Infrastructure Foundations

- **Tmux watchdog** (`scripts/tmux-watchdog.ts`) — monitors Claude Code panes every 5 s; auto-confirms `--dangerously-load-development-channels` prompts in all windows (not just active sessions); detects stalls, credential prompts, editor locks
- **Google AI provider** — Gemma 4 models (e.g. `gemma-4-31b-it`); `GOOGLE_AI_API_KEY` + `GOOGLE_AI_MODEL`
- **`/interrupt` command** — sends Escape to Claude Code session bound to current topic (forum) or active session (DM); no session picker, no switch
- **Voice status DB tracking** (`v1.27.7`) — `voice_status_messages` table; stale "downloading…" messages recovered on bot restart
- **TTS audio format tags** — each provider tags output (`mp3`/`wav`); Telegram receives correct MIME type and filename
- **message_queue deduplication** (`v1.27.6`) — partial unique index `(chat_id, message_id)` + `ON CONFLICT DO NOTHING` prevents double delivery after Docker restart
- **Heartbeat failure counter** — `channel.ts` exits after 2 consecutive DB errors (was silently retrying forever)
- **E2E test scaffolding** — Playwright config + API and dashboard test projects in `tests/`

### v1.23.0

#### Voice Replies (TTS) — Yandex SpeechKit + Smart Triggers

- **Yandex SpeechKit** replaces Piper as primary TTS provider (`utils/tts.ts`): REST v1 API, voice `alena`, `ru-RU`, format `mp3`, up to 5000 chars per request. Requires `YANDEX_API_KEY` + `YANDEX_FOLDER_ID` in `.env`.
- **Removed Piper** — local TTS was low quality and required a binary bundle; directory preserved but unused.
- **Groq Orpheus** (`canopylabs/orpheus-v1-english`) kept as fallback; English-only — avoid for Russian content. Free tier limit: **3600 tokens/day**. Upgrade to Dev Tier for production use.
- **TTS priority**: Yandex SpeechKit → Groq Orpheus (OpenAI TTS still in code but not wired as default — add `OPENAI_API_KEY` to activate multilingual fallback).
- **Two voice reply conditions** (`maybeAttachVoiceRaw`): (1) user sent a voice message → always reply with voice regardless of length; (2) reply text ≥300 chars (was 200) → auto-attach voice.
- **`isVoice` flag in queue** (`bot/media.ts`): voice messages enqueued with `attachments = {"isVoice": true}` so the channel adapter can detect and force a voice reply.
- **`forceVoice` propagation**: poller reads `row.attachments.isVoice` → sets `forceVoice` flag in `index.ts` → `tools.ts` passes it to `maybeAttachVoiceRaw` → `shouldSendVoice` check bypassed.
- **System note injected per message** (`channel/poller.ts`): if voice → "ALWAYS send a voice reply"; otherwise → "Replies ≥300 chars sent automatically".
- **`shouldSendVoice` regex fix** (`utils/tts.ts`): diff detection regex `^[+\-][^+\-]` incorrectly matched markdown list bullets (`- item`). Fixed to `^[+\-][^ +\-]` — only matches real diff lines like `+added` or `-removed`.
- **Files changed:** `utils/tts.ts`, `bot/media.ts`, `channel/poller.ts`, `channel/tools.ts`, `channel/index.ts`, `config.ts`

#### Session Lease: Force-Steal on Contention

- **Bug fixed** (`channel/session.ts`): when multiple `channel.ts` processes start simultaneously for the same project (e.g. batch restart), the loser would fail to acquire the lease, then try to INSERT a new session row — hitting the `idx_sessions_project_remote` UNIQUE constraint and crashing with a fatal error.
- **Fix**: after max retry attempts, force-update the lease on the existing session (unconditional `UPDATE`). The unique constraint exists precisely to enforce one remote session per project, so force-stealing is correct behavior.
- **Files changed:** `channel/session.ts`

#### run-cli.sh: Shared .env Loading

- **Bug fixed** (`scripts/run-cli.sh`): API keys set in `helyx/.env` (e.g. `GROQ_API_KEY`, `YANDEX_API_KEY`) were not available in non-helyx project channels because only the project's own `.env` was loaded.
- **Fix**: `load_env()` function now loads `helyx/.env` first, then overlays the project-specific `.env`. Already-set vars (e.g. Docker-injected `DATABASE_URL`) are never overridden.
- **Files changed:** `scripts/run-cli.sh`

#### Findings: TTS Provider Comparison

| Provider | Language | Quality | Limit | Notes |
|---|---|---|---|---|
| **Yandex SpeechKit** | ru-RU + multilingual | ★★★★★ | Pay-per-use | Best Russian, REST v1, `Api-Key` auth, `YANDEX_API_KEY` + `YANDEX_FOLDER_ID` required, service account needs `ai.speechkit.tts` IAM role |
| **Groq Orpheus** | English only | ★★★☆☆ | 3600 TPD (free) | `canopylabs/orpheus-v1-english`, WAV output, terrible for Russian; Dev Tier removes daily limit |
| **OpenAI TTS** | Multilingual | ★★★★☆ | Pay-per-use | `tts-1`, voice `nova`, MP3, good Russian; `OPENAI_API_KEY` must be set separately (not merged into `OPENROUTER_API_KEY`) |
| **Piper** | Russian | ★★☆☆☆ | Free, local | Offline, binary bundle, low naturalness; removed |

### v1.22.0

#### UX Improvements — Phase 1 & 2 (P1)
- **Voice to disconnected topic** (`bot/media.ts`): early exit before Whisper transcription with user-facing error + `/standalone` hint
- **Improved "session not active" message** (`bot/text-handler.ts`): shows project path, explains auto-reconnect, actionable `/standalone` and `/sessions` links; HTML-safe via `escapeHtml()`
- **Typing indicator refresh** (`bot/streaming.ts`): `startTyping()` every 4s with correct `message_thread_id` for forum topics; replaces raw `setInterval`
- **Queue depth feedback** (`bot/topic-queue.ts` + `bot/text-handler.ts`): queue position indicator shown when a message is queued behind another; `onQueued` callback with `.catch()`
- **`/quickstart` command** (`bot/commands/quickstart.ts`): 5-step onboarding guide for new users (forum setup → project add → launch Claude Code)
- **Session crash notifications** (`sessions/manager.ts` + `mcp/server.ts`): forum topic receives a message when a session terminates unexpectedly via `setTerminationCallback()`
- **`escapeHtml()` shared utility** (`bot/format.ts`): prevents HTML injection in all Telegram `parse_mode: "HTML"` messages
- **N+1 SQL eliminated** (`sessions/manager.ts`): `project_path` merged into existing SELECTs in `disconnect()` and `markStale()`

### v1.21.0

#### Security Hardening (P0)
- **Path traversal fix** (`utils/files.ts`): `doc.file_name` now sanitized via `basename()` + regex before use as disk path
- **Webhook secret enforced** (`mcp/server.ts`): bot refuses to start in webhook mode without `TELEGRAM_WEBHOOK_SECRET`
- **`isLocalRequest` narrowed** (`mcp/server.ts`): trusted range reduced from all RFC 1918 to loopback + 172.17.x (Docker bridge only)
- **`transcript_path` validated** (`mcp/server.ts`): `/api/hooks/stop` now checks path is under `/home`, `/root`, or `/tmp`
- **Port bound to localhost** (`docker-compose.yml`): port 3847 now `127.0.0.1:3847:3847` — external access only via Cloudflare Tunnel
- **`ref` parameter sanitized** (`mcp/dashboard-api.ts`): git ref validated by regex before passing to git
- **PRD:** `docs/requirements/security-hardening-2026-04-10/en/security-hardening.md`
- **Commit:** `e343bc4`

#### Per-Topic Parallel Processing
- New `bot/topic-queue.ts`: messages from different forum topics processed in parallel; same topic — sequential
- Webhook changed to fire-and-forget: bot returns 200 to Telegram immediately, preventing retries and double voice downloads
- Voice message processing moved into per-topic queue; status message shown before queue entry
- **Commit:** `0c30f7a`

#### Memory: Stop Hook + Proactive Recall
- Claude Code Stop hook auto-extracts project facts from session transcripts via `/api/hooks/stop`
- `scripts/save-session-facts.sh` installed by setup wizard into `~/.claude/settings.json`
- `extractFactsFromTranscript()` in `memory/summarizer.ts` parses `.jsonl` transcripts
- `project_add` now injects recall instructions into project `CLAUDE.md`
- **Commit:** `fbed5e3`

### v1.20.0

#### Forum Topics — One Topic Per Project

#### Forum Topics — One Topic Per Project
- Telegram Forum Supergroup: each project = one dedicated topic/thread
- `/forum_setup` creates topics for all existing projects, stores `forum_chat_id` in `bot_config`
- `/project_add` auto-creates a forum topic when forum is configured
- Message routing: `sessions/router.ts` resolves `message_thread_id` → project → active session
- General topic (thread_id=1) = control channel only; text/media routing blocked
- Status updates and permission requests go to the correct project topic
- `reply` and `update_status` MCP tools auto-inject `message_thread_id` in forum mode
- Forum config cached in-memory (`bot/forum-cache.ts`), invalidated after `/forum_setup`
- DB migration v13: `forum_topic_id` on `projects`, `bot_config` table
- `/forum_sync`, `/topic_rename`, `/topic_close`, `/topic_reopen` management commands
- 34 new unit tests in `tests/unit/forum-topics.test.ts`
- Backward compatible: DM mode works unchanged when forum not configured
- **PRD:** `docs/requirements/forum-topics-2026-04-09/en/forum-topics.md`
- **Commits:** acb1d6d, bece340, 4ee1d05

### v1.18.0

#### Service Layer
- Introduced `services/` directory — thin typed wrappers over raw SQL for all domain operations
- `SessionService` — `rename()`, `get()`, `list()`, `delete()`, `create()`
- `ProjectService` — `create()`, `get()`, `list()`, `start()`, `stop()`, `delete()`; `create()` handles INSERT + remote session registration atomically
- `PermissionService` — `transition()` with state machine validation (pending → approved/rejected/expired); idempotency guard rejects re-transitions into terminal states
- `MemoryService` — `reconcile()`, `save()`, `recall()`, `forget()`
- Bot commands and callbacks now call services instead of raw SQL: `commands/projects.ts`, `commands/session.ts`, `commands/project-add.ts`
- **Files changed:** `services/session-service.ts` (new), `services/project-service.ts` (new), `services/permission-service.ts` (new), `services/memory-service.ts` (new), `bot/commands/projects.ts`, `bot/commands/session.ts`, `bot/commands/project-add.ts`, `bot/callbacks.ts`

#### Structured Logging (Pino)
- Replaced all `console.log/error/warn` with Pino structured logging across the entire codebase
- `logger.ts` exports two loggers: `logger` (stdout, for main bot) and `channelLogger` (stderr fd 2, for MCP stdio compatibility)
- All log entries include structured fields: `{ sessionId, chatId, messageCount }` — no more string interpolation
- `LOG_LEVEL` env var controls log verbosity (default: `info`)
- **Files changed:** `logger.ts` (new), `channel/` modules, `sessions/manager.ts`, `memory/summarizer.ts`, `mcp/dashboard-api.ts`, `bot/bot.ts`, `bot/access.ts`, `bot/streaming.ts`, `bot/media.ts`, `bot/callbacks.ts`, `bot/commands/`

#### Channel Adapter Refactor (7 modules)
- `channel.ts` monolith (1 file) split into `channel/` directory with 7 focused modules
- `channel/index.ts` — entrypoint, initialization
- `channel/session.ts` — session lifecycle (register, stale detection, local/remote modes)
- `channel/permissions.ts` — permission request forwarding to Telegram
- `channel/tools.ts` — MCP tool registry and dispatch
- `channel/status.ts` — live status message management
- `channel/poller.ts` — `message_queue` polling loop
- `channel/telegram.ts` — Telegram message formatting helpers
- **Files changed:** `channel/` directory (new), `channel.ts` (now a thin re-export shim)

#### Environment Validation (Zod)
- All `process.env.*` reads centralized in `config.ts` with Zod schema validation
- Bot fails fast at startup on missing required vars (clear error vs. runtime crash)
- Remaining `process.env.*` scattered across `utils/transcribe.ts`, `utils/files.ts`, `bot/commands/admin.ts` migrated to `CONFIG.*`
- **Files changed:** `config.ts`, `utils/transcribe.ts`, `utils/files.ts`, `bot/commands/admin.ts`

#### Security Defaults
- `ALLOWED_USERS` is now required at startup — bot exits with a clear error instead of silently serving all users
- `ALLOW_ALL_USERS=true` must be set explicitly if you want unrestricted access
- Protects against accidental public exposure after misconfigured deploys
- **Files changed:** `config.ts`, `bot/access.ts`

#### Permission State Machine
- Formal transition table: `pending → approved | rejected | expired` (all terminal)
- `PermissionService.transition()` validates state before writing — no double-approvals or race conditions
- Idempotency guard in Telegram callback handler: checks current status before processing, replies "Already handled" on duplicate delivery
- **Files changed:** `services/permission-service.ts`, `bot/callbacks.ts`

#### Unit Test Suite (43 tests)
- Pure unit tests with no DB, no network, no Telegram dependencies
- `tests/unit/session-lifecycle.test.ts` — 15 tests: state transitions, `sessionDisplayName`, disconnect rules per source type
- `tests/unit/permission-flow.test.ts` — 15 tests: valid transitions, terminal state blocking, idempotency, auto-approve patterns
- `tests/unit/memory-reconciliation.test.ts` — 13 tests: `parseReconcileDecision()` ADD/NOOP/UPDATE/DELETE parsing, similarity threshold logic
- `bun test tests/unit/` runs in ~24ms (all pure functions, no I/O)
- `package.json` scripts: `test` → unit only, `test:unit` → explicit, `test:e2e` → Playwright
- **Files changed:** `tests/unit/session-lifecycle.test.ts` (new), `tests/unit/permission-flow.test.ts` (new), `tests/unit/memory-reconciliation.test.ts` (new), `package.json`

#### Cleanup Jobs — DRY_RUN Mode
- Hourly cleanup job now supports `CLEANUP_DRY_RUN=true` for safe inspection without deleting
- All cleanup actions logged with Pino: counts of deleted rows per table
- **Files changed:** `memory/cleanup.ts`

### v1.17.0

#### Voice Transcription Live Progress
- Status message updates every 5s while Groq/Whisper transcribes: `🎤 Transcribing... (15s)`
- Timer only starts for voice messages ≥10s (short ones complete before first tick)
- Race condition guard: `cancelled` flag prevents the progress edit from overwriting the final transcription result
- **Files changed:** `bot/media.ts`

#### Session Timeline
- `GET /api/sessions/:id/timeline` — merged, chronologically sorted messages + memories (tool calls included when manually approved via Telegram)
- Webapp: new 🕐 **Timeline** tab — message bubbles + 🧠 memory events (purple blocks) interleaved, filter by All/Messages/Memories, "Load older" pagination, auto-refresh 5s (skips reset when paginated)
- Replaced the 💬 Messages tab — Timeline supersedes it with richer context
- `/session_export [id]` Telegram command — sends full session as a `.md` transcript file (capped at 5000 rows per type)
- **Files changed:** `mcp/dashboard-api.ts`, `dashboard/webapp/src/api.ts`, `dashboard/webapp/src/components/SessionTimeline.tsx` (new), `dashboard/webapp/src/App.tsx`, `bot/commands/admin.ts`, `bot/handlers.ts`, `bot/bot.ts`

### v1.16.0

#### Memory Export / Import
- `/memory_export [project_path]` — exports all active memories as a JSON manifest file
- `/memory_import` — send exported file with this caption; runs Smart Reconciliation on each entry (add/update/skip)
- Optional project filter: `/memory_export /home/user/project` exports only that project's memories
- **Files changed:** `bot/commands/memory-export.ts` (new), `bot/handlers.ts`, `bot/bot.ts`

#### Permission History Analytics
- `GET /api/permissions/stats` — summary (total/allowed/denied/always/pending) + top-15 tools breakdown, filterable by `session_id` and `days`
- Webapp Session Monitor: new **Permission History** section — summary counts + bar chart of top 8 tools with allow-rate indicator
- `/permission_stats [days]` Telegram command — ASCII bar chart per tool (default: 30d, max 365d)
- **Files changed:** `mcp/dashboard-api.ts`, `dashboard/webapp/src/api.ts`, `dashboard/webapp/src/components/SessionMonitor.tsx`, `bot/commands/admin.ts`

#### Webapp: Expanded Session Monitor
- **API Stats (global)**: requests / errors / avg latency / tokens (total, input, output) / estimated cost / per-model breakdown
- Time window selector: 24h / Since restart / All time (shared with Permission History)
- Stats sourced from global `api_request_stats` (CLI sessions don't write session-scoped rows)
- **Files changed:** `mcp/dashboard-api.ts`, `dashboard/webapp/src/api.ts`, `dashboard/webapp/src/components/SessionMonitor.tsx`

### v1.15.0

#### Webapp: Active Session Fix
- Webapp now opens the user's actual active session instead of the first globally active session
- New `GET /api/sessions/active` reads `chat_sessions` table by JWT user's Telegram ID
- `App.tsx` calls both `/api/sessions` and `/api/sessions/active` in parallel; prefers user's session
- **Files changed:** `mcp/dashboard-api.ts`, `dashboard/webapp/src/api.ts`, `dashboard/webapp/src/App.tsx`

#### Webapp: Expanded Session Monitor
- Token usage section: API calls, total/input/output tokens for the session lifetime
- Tool call history: last 15 calls with color-coded status (green=allow, red=deny, yellow=pending)
- Message count added to Session info row
- Manual refresh button; auto-refresh interval changed to 5s
- Bug fix: `handleSessionDetail` now selects `project` and `source` columns (previously missing)
- **Files changed:** `mcp/dashboard-api.ts`, `dashboard/webapp/src/api.ts`, `dashboard/webapp/src/components/SessionMonitor.tsx`

#### Webapp: Messages Tab
- New 💬 Messages tab with chronological chat history
- Bubble UI: user messages right, assistant/system messages left
- Tap to expand truncated messages (>400 chars)
- Pagination: loads 30 messages at a time, "Load older" button
- Auto-refresh every 5s; auto-scrolls to latest on first load
- Uses existing `GET /api/sessions/:id/messages` endpoint
- **Files changed:** `dashboard/webapp/src/components/MessageHistory.tsx`, `dashboard/webapp/src/App.tsx`, `dashboard/webapp/src/api.ts`

#### Webapp: Cache Fix
- `index.html` now served with `Cache-Control: no-store`
- Hashed asset files served with `Cache-Control: public, max-age=31536000, immutable`
- Prevents Telegram WebView from serving stale JS after deploys
- **Files changed:** `mcp/dashboard-api.ts`

#### Project Knowledge Memory
- Auto-scan on session registration: reads README, package.json, entry points; LLM synthesizes 3–7 durable facts
- Session-end extraction: second LLM pass after `summarizeWork()` extracts durable project facts (not session-specific events)
- `scan_project_knowledge` MCP tool for manual/force rescan
- `/project_facts` and `/project_scan` Telegram commands
- **Files changed:** `memory/project-scanner.ts` (new), `memory/summarizer.ts`, `mcp/tools.ts`, `bot/commands/`, `bot/handlers.ts`, `bot/bot.ts`

### v1.14.0 (previously v1.14.0)

#### README Fixes — Ollama Optional, Missing Env Vars
- Ollama marked as "Optional (semantic memory search only)" in prerequisites table
- Added `CLAUDE_MODEL` and `MAX_TOKENS` to env vars table with defaults
- Fixed `OLLAMA_URL` from required → optional
- **PRD:** `docs/requirements/readme-env-vars-fix-2026-04-09/en/readme-env-vars-fix.md`

#### E2E Test Suite + CI Workflow
- Playwright test suite: 20 tests across API (sessions, git, auth) and dashboard (static serving, cache)
- `globalSetup` generates JWT from bot token — no browser required for auth
- `bun test` / `bun test:api` in root `package.json`
- `.github/workflows/e2e.yml` ready — waiting for GitHub secrets to activate

#### Google AI Provider in Setup Wizard
- Re-added Google AI (Gemma 4) as interactive option in `helyx setup`
- Wizard now presents all four supported providers: Anthropic / Google AI / OpenRouter / Ollama
- Collects `GOOGLE_AI_API_KEY` and optionally `GOOGLE_AI_MODEL` (default: `gemma-4-31b-it`)
- **Files changed:** `cli.ts` (~lines 111–130, provider selection block)

#### MCP Tools: react and edit_message in Channel Adapter
- Added `react` (set emoji reaction) and `edit_message` (edit bot message) to channel.ts stdio MCP adapter
- Both tools now work in all connection modes (HTTP MCP server + stdio channel adapter)
- **Files changed:** `channel.ts` (ListToolsRequestSchema + CallToolRequestSchema handlers)

### v1.13.0

#### Telegram Mini App — Claude Dev Hub
- Mobile-first WebApp accessible via "Dev Hub" button in Telegram
- Features: git browser (file tree, commit log, diffs), permission manager (Allow/Deny/Always Allow), session monitor
- Full spec: `dashboard/webapp/SPEC.md`
- **Files changed:** `dashboard/webapp/`, `bot/main.ts`, `bot/commands/`
- **Commits:** 4b71911, 502bb68, ada5d4b

### v1.12.0

#### Local Session Management
- Delete local sessions from Telegram via `/sessions` inline buttons (🗑 Delete)
- Delete local sessions from dashboard (Sessions table, Delete action column)
- `source` field in sessions API (`GET /api/sessions`, `GET /api/overview`) returns `source: "remote" | "local" | "standalone"`
- **Commits:** 3feb0f5

#### Session Source Refactoring
- Three distinct session modes: `remote` (persistent via tmux), `local` (temporary per process), `standalone` (no DB registration)
- `CHANNEL_SOURCE` env var determines behavior
- Plain `claude` without `CHANNEL_SOURCE` set now skips DB entirely (no phantom sessions)
- **Commits:** 3feb0f5, e88efb3

#### CLI Changes
- `helyx start` — spawns `claude` directly with `CHANNEL_SOURCE=local` (no `run-cli.sh`)
- `helyx restart` — syncs `TELEGRAM_BOT_TOKEN` from `.env` into `~/.claude.json` MCP server config
- `run()` helper — new `stream: true` option pipes stdout/stderr directly to terminal (real-time build output)

### v1.11.0

#### Dashboard Project Management
- Projects page — create, start, stop projects directly from web dashboard (previously Telegram-only)
- SSE notifications — `GET /api/events` streams `session-state` events to dashboard
- Browser notifications — dashboard requests Notification permission, shows push on session state changes
- Projects API — `GET/POST /api/projects`, `POST /api/projects/:id/start|stop`, `DELETE /api/projects/:id`

#### Memory TTL per Type
- Each memory type has its own TTL: `fact` 90d, `summary` 60d, `decision` 180d, `note` 30d, `project_context` 180d
- Hourly cleanup — expired memories deleted automatically based on `created_at`
- Configurable via `MEMORY_TTL_FACT_DAYS`, `MEMORY_TTL_SUMMARY_DAYS`, etc.
- DB migration v9 — `archived_at` column + partial index on `memories` table

### v1.10.0

#### Smart Memory Reconciliation
- LLM-based deduplication — before saving, vector search finds similar memories via cosine similarity, Claude Haiku decides ADD / UPDATE / DELETE / NOOP
- `/remember` shows outcome: `Saved (#N)` / `Updated #N` / `Already known (#N)`
- `project_context` deduplication — session exit summaries update existing context instead of accumulating duplicates
- Graceful fallback — Ollama or Claude API unavailable → plain `remember()`, no data loss
- Config vars: `MEMORY_SIMILARITY_THRESHOLD` (0.35), `MEMORY_RECONCILE_TOP_K` (5)
- **Commits:** 85aa582, d7e3176, d782f5e

### v1.9.0

#### Session Management Redesign
- **Persistent Projects** — `projects` DB table, `/project_add` command saves projects (not JSON file)
- **Remote/Local Sessions** — one remote session per project (persistent), multiple local (temporary per process)
- **Work Summary on Exit** — local session exit triggers AI summary of work done ([DECISIONS][FILES][PROBLEMS][PENDING][CONTEXT]), vectorized to long-term memory
- **Session Switch Briefing** — switching sessions shows last project context summary, injected as system context
- **Semantic Search** — `search_project_context` MCP tool + `/search_context` bot command
- **Archival TTL** — messages and permission_requests archived on summarize, deleted after `ARCHIVE_TTL_DAYS` (30 days default)
- **Status vocab** — `active | inactive | terminated` (was `active | disconnected`)
- DB migrations v6-v8 — projects table, archived_at columns, project_id FK, unique remote-per-project constraint
- **Commits:** df57eda, f52c7f5, 2994474, 4614a78

### v1.8.0

#### Skills & Commands Integration
- `/skills` — Interactive skill browser with inline buttons (reads from `~/.claude/skills/`)
- `/commands` — Custom command launcher (reads from `~/.claude/commands/`)
- `/hooks` — View configured Hookify rules
- Deferred input — Tools requiring args prompt user then enqueue
- Icon support — 38+ emojis for quick visual identification

#### Session Management Commands
- `/add` — Register project as Claude Code session (prompts for path, auto-switches)
- `/model` — Select Claude model via inline buttons (stored in `cli_config.model`)
- Adapter pattern — `adapters/ClaudeAdapter` (message_queue polling), extensible registry
- Session router — `sessions/router.ts` typed routing: standalone / cli / disconnected

#### CLI Refactoring
- `start [dir]` — Register + launch project in current terminal
- `docker-start` — New command for `docker compose up -d`
- `add [dir]` — Now registration-only (saves to config + bot DB, no launch)
- `run [dir]` — New command to launch registered project in terminal
- `attach [dir]` — New command to add window to running tmux `bots` session
- tmux session renamed — `claude` → `bots`

### Earlier Versions (v1.0–v1.7)

Core features established in foundational releases:
- Multi-Session MCP Server (HTTP, port 3847) with tool registry
- Channel Adapter (stdio MCP bridge to Claude Code, LISTEN/NOTIFY)
- One Session Per Project (reuse session on reconnect)
- Auto-Named Sessions (based on project directory basename)
- Standalone Mode (bot responds directly via LLM API)
- Voice Messages (Groq whisper-large-v3 with local Whisper fallback)
- Image Analysis (Claude API in CLI mode, Anthropic API in standalone)
- Auto-Summarization (15 min idle timeout)
- Dual-Layer Memory (short-term sliding window + long-term pgvector embeddings)
- Persistent Projects (projects table as permanent registry)
- Web Dashboard (React + Tailwind, stats/logs/memory/sessions pages)
- Permission Forwarding (Allow / Always / Deny inline buttons with diff preview)
- Statistics & Logging (`/stats`, `/logs`, dashboard charts)
- CLI Tool (setup wizard, session management, Docker integration)

---

## 🚧 In Progress

None currently.

---

## 📋 Planned

These items have PRDs written and are ready to implement.

Package-level tracking lives in
[`docs/requirements/roadmap.md`](requirements/roadmap.md) — order, blockers and
status per package. This section keeps the release-facing summary.

### Observability, Review Operations & Coverage — Three Packages

Opened 2026-08-05 from a survey of monitoring and review gaps; nine findings in
four blocks.

- **[Self-observability](requirements/self-observability-2026-08-05/README.md)** — the system does not notice its own failures. Fact extraction has never run inside the container (4136 warnings); nothing watches the bot's error stream; the health analyst's container list omits exited containers; a send into a deleted forum topic is accepted and misdelivered in silence (fix written, undeployed). `spec ready`, first in order.
- **[Reviewer operations](requirements/reviewer-operations-2026-08-05/README.md)** — reviewer availability is checked only when a person opens `/reviewers`, reports are printed and discarded although `keryx memory ingest --from-review` exists to receive them, and no review runs without being asked. `spec ready`.
- **[I/O layer coverage](requirements/io-layer-coverage-2026-08-05/README.md)** — gate WARN at 47.90% against a 60% floor. Corrects the record: the `test-postgres` fixture that the 2026-08-03 programme note calls a blocker exists and is in use. `spec ready`, after self-observability, since both touch `scripts/supervisor.ts`.

### GitHub Actions E2E CI — Restore the Workflow
- The e2e suite exists (`tests/e2e/`, Playwright, JWT minted in `global-setup.ts` without a browser) but nothing runs it in CI. `.github/workflows/e2e.yml` was **deleted** in `5bab380` — a self-hosted bot has no public URL for a GitHub runner to reach, so the workflow could only ever have tested a deployment that happens to be exposed.
- **Blocked on:** deciding what CI should point at — a throwaway stack stood up inside the job (bot + postgres via compose, `TEST_BASE_URL=http://localhost:3847`), or the live deployment, which then needs its URL and a bot token as repository secrets.
- **Note:** an earlier version of this entry claimed the workflow was committed and merely waiting on three secrets. It was not; the file had already been removed.

---

## 💡 Future Ideas

Features identified as valuable but without PRDs yet.

### Multi-User Support
- Separate session namespaces per Telegram user
- Per-user memory and context isolation
- Role-based access control (read-only, admin, etc.)
- **Why:** Current bot is single-user (`ALLOWED_USERS` whitelist only). Teams and shared projects need isolation.
- **Effort:** High — major schema changes (user_id FK in sessions, memories, projects)

### Inline Mode
- Respond in any Telegram chat via `@bot` mention (not just private chat)
- Forward task updates to group chats or channels
- **Why:** Currently bot only works in private DMs. Shared task coordination requires a workaround.
- **Effort:** Medium — grammY supports inline queries; main work is adapting context routing

### Batch Deduplication
- Retroactive cleanup of existing duplicate memories
- LLM-driven reconciliation of entire `memories` table
- **Why:** Smart Memory Reconciliation (v1.10) only applies to new memories. Backlog may still have duplicates.
- **Effort:** High — scanning and reconciling 10K+ records; careful transaction handling

### Graph-Based Memory Relationships
- Track relationships between memories: depends_on, relates_to, contradicts, extends
- Use graph for more intelligent reconciliation and search
- **Why:** Currently memories are flat records with no explicit connections.
- **Effort:** Very High — requires schema redesign (separate relationships table, graph query logic)

### Per-Message Provider Override
- ~~Easy switching between providers mid-session~~ — ✅ shipped in v1.52.0: `/projects` → ⚙️ switches provider and model for a running project
- Remaining: per-message override (`/use google-ai`, then send message) without changing the project's configured provider
- **Why:** provider and model are now per-project and switchable on the fly, but a single message still cannot borrow a different provider.
- **Effort:** Medium — routing logic in message handler + provider config per session

### Remote Access via SSH Tunnel (Automated)
- Auto-setup Cloudflare Tunnel or frp tunnel for remote laptop deployment
- `helyx setup-tunnel` command
- **Why:** Extended guide exists (`guides/remote-laptop-setup.md`); could be fully automated.
- **Effort:** High — tunnel management, DNS setup, certificate rotation

### Persistent Dashboard State
- Dashboard state survives page reload
- Deep linking via query params (`?tab=memory&type=fact&sort=recent`)
- LocalStorage for user preferences
- **Why:** Dashboard loses state on refresh (scroll position, open menus, filters).
- **Effort:** Low — localStorage middleware + query param routing

### Conversation Threading
- ~~Group messages by session/project in Telegram topic threads~~
- ~~Telegram topic per project~~
- ✅ Implemented in v1.20.0 — Forum Supergroup mode with per-topic routing

---

## How to Keep This Updated

### When to Update

**Add items to Planned:**
- When a new PRD is created in `docs/requirements/` → add PRD filename and brief description

**Move items to In Progress:**
- When work starts on a feature branch (`feat/...`); add branch name

**Move items to Done:**
- When PR is merged to `main` and released in a version tag
- Group by version number (descending), add commit hashes

**Update Future Ideas:**
- Add ideas when identified in discussions/issues
- Remove ideas that get PRDs (move to Planned)

### Where to Check

- **Latest commits:** `git log --oneline -40`
- **All PRDs:** `docs/requirements/*/en/*.md` (newer dates = higher priority)
- **Shipped features:** README.md "Recent Changes" sections
- **Guides:** `guides/` directory for documented workflows

---

## Quick Links

- **[README](../README.md)** — Features, Quick Start, Architecture diagram
- **[Architecture](../guides/architecture.md)** — Module map, service layer, logging, testing internals
- **[Human Spec](spec/en/spec.md)** — Full project specification for developers
- **[AI Spec](spec/ai/spec.md)** — Machine-readable spec for AI agents
- **[Usage Scenarios](../guides/usage-scenarios.md)** — Common workflows
- **[Memory System](../guides/memory.md)** — Short-term and long-term memory details
- **[Webapp Guide](../guides/webapp.md)** — Telegram Mini App features
- **[MCP Tools](../guides/mcp-tools.md)** — Available MCP tools for Claude Code
- **[Remote Laptop Setup](../guides/remote-laptop-setup.md)** — Deploy on remote machines

---

**Last updated:** 2026-08-02 (v1.54.0)
