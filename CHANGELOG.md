# Changelog

## v1.61.0

### feat: daily cleanup of old worktrees and caches

Once a day (`WORKSPACE_CLEANUP_AT`, 09:30 host time by default, `off` disables) the supervisor looks for what
agents leave in projects.

- Deleted without asking: worktrees in `.worktrees/`, `.claude/worktrees/`, the review folders under
  `.metaproject/` or the temp directory, and tool
  caches that git ignores, if nothing in them changed for 7 days, no process or session works there, and
  nothing in them exists only there. A report goes to the helyx topic.
- Asked about in the helyx topic, with 🗑 and 📌 buttons per folder: uncommitted or untracked files, commits that
  are on no remote, ignored files such as `.env` that differ from the project's own, locked worktrees,
  worktrees in other places, and folders git does not know. 📌 is asked again after 30 days. At most two cards a
  day, the largest folders first; clean worktrees in other places share one card and one 🗑 button.
- Linked `node_modules` and files that keryx generates (the code graph, test context) are not a reason to ask.
- A folder that changed after the question is not deleted, even after 🗑.
- Branches and stashes are never deleted.

`bun scripts/workspace-cleanup.ts` prints what would happen and deletes nothing. Uses migration 62.

### fix: a session started by hand no longer writes to a project's topic

Claude Code's hooks fire for every session on the machine, and helyx matched them to a project by folder. So
a `claude` started by hand in a project's folder sent its answers to that project's topic, had them spoken,
closed the turn of helyx's own session there, and sent its questions to Telegram. Now only sessions that
helyx started (`helyx up`, `run`, `open` or the bot) do that. A `claude -p` run by such a session does not
either. Project facts are still saved from every session.

### docs: neutral project names in examples

Docs, comments and test fixtures use made-up project names instead of real ones. No behaviour changes.

### feat: summaries through a separate API, with the secrets scan

`SUMMARIZE_API_KEY` and `SUMMARIZE_API_MODEL` send summaries, project facts and memory deduplication to an
OpenAI-compatible API (`SUMMARIZE_API_BASE_URL`, OpenRouter by default). Text is scanned with `keryx` first; if
the scan finds a secret or cannot run, nothing goes to any remote model. On failure the local
`SUMMARIZE_MODEL` or the main provider answers, as before.

### fix: memory deduplication

- It called Anthropic directly, so without `ANTHROPIC_API_KEY` every similar memory logged
  `[memory] reconcile failed` and was saved as a duplicate. It now uses the configured remote model, and
  without one saves the memory with no error.
- A decision to update an existing memory never matched its id and was saved as a duplicate too.
- A decision to delete is ignored when it names a memory the model was not shown.

### fix: a full restart includes the admin daemon

`helyx full-restart` and ♻️ Полный рестарт left the admin daemon running, and with it the supervisor on
old code. Both restart it as the last step, and refuse to when that would kill the tmux server.
The first ♻️ after this update still runs the old steps, because the running daemon executes them: use
`helyx full-restart` in a terminal once.

### fix: months-old messages are no longer delivered after a restart

v1.60.0 began releasing messages that a crashed channel had claimed, whatever their age, so sessions got
messages from September. Undelivered messages older than 8 days are now listed in the project's topic
instead. The limit is above seven days because a weekly usage limit can hold a queue that long.

## v1.60.0

### feat(voice): Russian speech from Sber, local and opt-in

Text-to-speech: `GIGA_ENGINE` adds GigaEdge (`ru-giga-m01` male by default, `ru-giga-f01` female via
`GIGA_VOICE`) as the first Russian voice, delivered as Ogg/Opus. A failed, empty or hung engine (20 s)
falls through to Piper, then Yandex, as before. English is untouched.

Speech-to-text: `GIGA_ASR_MODEL_DIR` keeps GigaAM-v4 (sherpa-onnx, punctuation and digits) resident in a
child process, loaded on the first voice message and killed after `GIGA_ASR_IDLE_MINUTES` (15) without
one, so its ~1.1 GB is returned (a worker thread did not return it). A 7 s phrase decodes in ~0.2 s once
loaded, against 3-8 s through the per-message engine. Telegram's Ogg/Opus is decoded in-process because the
container has no ffmpeg. Order: resident GigaAM, per-message engine (`GIGA_ASR_ENGINE`), Groq, Whisper.

Both are off until their variables are set. Tests pin them empty so the provider-order tests do not
depend on a machine's `.env`.

### fix: "Always" on a database that ran another migration 58

An unmerged branch used the same migration number, and a database that ran it
would have skipped the column "Always" needs, without an error. Migration v61
adds the column where it is missing.

### feat: proof that Claude got a Telegram message

`delivered` in `message_queue` only ever meant "written to Claude Code's pipe".
The channel now looks for the message in Claude Code's own session transcript
and records `seen_at` when it appears there, and `answered_at` on the first
reply after that.

- **⚡ now means Claude has the message.** Until then it keeps 👀, for example
  while it waits behind a long turn.
- **💯 goes to every message a reply answers**, not only to the last one sent.
- The supervisor's "message re-sent" alert says whether Claude had received the
  message.
- `bun scripts/probe-channel-delivery.ts` checks that the transcript still
  records messages this way. Run it after a Claude Code update if ⚡ stops
  appearing.

**Upgrade with `helyx full-restart`**: the bot applies the migration, the
sessions pick up the channel.

### fix: an unanswered question is re-sent once, not every ten minutes

The supervisor looked for its "already re-sent" mark on a copy of the text that
never carries it, so one unanswered question went to Claude again every ten
minutes until it was half an hour old.

### feat: review findings in Telegram, per project

- The automatic review of a settled branch now posts a card with the findings
  themselves: severity, file and line, and who reported them. **Fix** hands
  them to the project's session, **Skip** dismisses them and keeps them out of
  the next review of that branch, **Full report** sends the reviewers' answers
  as a file.
- Reviews run per project, each against its own trunk (`main`, `master` or
  whatever the remote calls it). Turn projects on in `/reviewers_auto`. They are
  off by default because the project's diff goes to every enabled reviewer; the
  helyx checkout stays on, as before.
- The card goes to the project's topic, or to the supervisor topic without one.

**Upgrade with `helyx full-restart`**: the bot applies the migration and answers
the buttons, the host's supervisor posts the cards.

### feat: say when Claude Code changes version

helyx relies on parts of Claude Code that can change in any release, and Claude
Code updates itself. The first session started on a version this host has not
run before now sends one message to the supervisor topic, with the command that
puts the previous version back.

`helyx setup` and `helyx mcp-register` put Claude Code on its `stable` update
channel, about a week behind, with the installed version as the minimum. A
channel you already chose is kept. **On an existing installation, run
`helyx mcp-register` once.** See `docs/claude-code-versions.md`.

### feat: a morning digest in the supervisor topic

- Once a day, at 09:00 host time, one message says who is waiting for you and
  what each project answered in the last 24 hours. Questions and permission
  requests that timed out overnight count as waiting until you write to that
  session. Set `MORNING_DIGEST_AT` to another time, or to `off`.
- `/api/stats/claude-code` counts each API response once. Claude Code writes a
  response as several transcript lines that repeat its usage, so token and cost
  totals were too high. The digest shows no cost yet: output tokens in a
  transcript can be a placeholder, and that is not solved here.

### fix: keep text on this machine until it is meant to leave

- A voice reply is checked for secrets before Groq or OpenRouter rewrites it for
  speech, not only before a remote voice reads it. If the check finds something
  or cannot run (`keryx` is not installed), the text is read as it is by the
  local voice. `EXTERNAL_BOUNDARY_SCAN_ENABLED=false` turns the check off.
- The Docker image now includes the `keryx` scanner that this check runs. The
  container had none, so its checks always failed closed: remote voices and
  auxiliary LLM calls made by the bot were withheld. They work again for text
  that passes. The image grows by about 41 MB.
- A private chat with no session selected asks you to choose one instead of
  sending the message to the LLM. **To keep chatting with the LLM, send
  `/standalone` once after upgrading.**
- A file sent while its session restarts waits in the queue instead of going to
  the LLM.

### fix: findings of the December 2026 project review

**Upgrade with `helyx full-restart`.** `/mcp` now requires a token, and the
restart registers it for you. A laptop set up with `helyx remote` has to run it
again.

Access and permissions:

- `/mcp` accepts only direct local connections that carry the installation's
  token. The Cloudflare guide publishes only the paths Telegram needs.
- `save_skill` is gone from both MCP servers. A proposed skill is approved in
  Telegram, by the operator.
- "Always" applies to one project instead of every project, and for Bash to
  that exact command. **Rules saved earlier stay in force**: look for `Bash(*)`
  in `~/.claude/settings.local.json` and in
  `~/.claude/projects/*/settings.local.json` and remove it if you don't want it.
- Sessions start without helyx's own credentials in their environment, and a
  project's `.env` may set only API keys, `*_TOKEN` values and `ANTHROPIC_MODEL`.
  Add other names to `HELYX_PROJECT_ENV_ALLOW` in helyx's `.env`.
- `.env` and the generated channel config are readable by their owner only.

Reliability:

- Stop and Start no longer repeat messages that were already answered, and a
  message claimed by a session that crashed is delivered again.
- Supervisor checks cover every project instead of only those in the `bots`
  tmux session.
- A bot restart keeps permission requests that are still waiting for an answer.
- The Mini App can answer permission requests again.
- A session keeps running through a database outage and reconnects.

Installing and data:

- Re-running `install.sh` updates an installation made from a release tag, and
  stops if it cannot.
- Dependencies are locked: `bun.lock` is committed for all three packages.
- `helyx restore <file>`; backups default to `~/backups/helyx` and no longer mix
  `pg_dump` warnings into the dump.

### chore: remove or switch off what is not used

**Upgrade with `helyx full-restart`.** The tools below live in both the bot and
the sessions. No table or saved skill is deleted.

Skills:

- `propose_skill`, `curator_run`, `curator_status` and the weekly curator are
  gone. Old approval buttons only say so.
- Loading a skill saved in the database no longer runs its inline shell and no
  longer writes it to `~/.claude/skills`. Copies written earlier stay there:
  look in `~/.claude/skills/agent-created/` and delete what you do not want.
  Skill files you put on disk yourself still have their shell expanded.

Voice:

- `auto` speaks with Piper, then Yandex for Russian. **English without a Piper
  voice is no longer spoken**; it used to fall back to Kokoro and Groq. Kokoro,
  Groq and OpenAI still work when named in `TTS_PROVIDER`.
- Replies are no longer rewritten by Groq or OpenRouter before they are spoken.
  `TTS_LLM_NORMALIZE=true` brings that back.

Dashboard and setup:

- The desktop dashboard is hidden. `ENABLE_DESKTOP_DASHBOARD=true` brings it
  back. The Mini App and the API are unchanged, so this is not a security
  control.
- Setup no longer requires an LLM key, and offers only Piper and Yandex voices.
- `.metaproject` stays out of the Docker image, except the scanner's policy file.

## v1.59.1

### fix(channel): the response guard's stuck cap assumed every provider streams

MiniMax answers in one block with no incremental output, so tmux sat silent for
the whole turn — 20-30 minutes was observed in production on ml-lab and olimpyx.
The guard's rearm cap (6 cycles, 30 minutes) was built around a streaming
assumption every provider in use actually held; against MiniMax it fired on
ordinary, successful replies, deleting the status and requeuing a question that
had already been answered.

`providers.streams` (migration v57, default `true` — no change for any existing
provider) lets a provider opt out of that assumption. The guard reads it fresh
each cycle and widens the cap to 24 cycles (2 hours) rather than disabling the
check outright, so a genuinely dead session on a non-streaming provider is still
caught, just later. MiniMax's own provider row is flagged `streams = false`.

Root cause for the MiniMax auth failures underneath this (fixed earlier, same
investigation): Claude Code's interactive mode prefers an already-logged-in
Claude Max OAuth session over `ANTHROPIC_API_KEY`, but not over
`ANTHROPIC_AUTH_TOKEN` — undocumented, found by intercepting traffic. Every
other third-party provider already used `bearer`; MiniMax was the first
`api_key` case and the first where the choice mattered.

Also fixes `migrations-apply.test.ts`'s autostart-replay test, which deleted
migration 56's `schema_versions` row by version number and expected it alone to
reapply — that only worked while 56 was the registry's last migration, and
`runMigrations` resumes from `MAX(version)`, so once 57 existed above it the
row was never backfilled.

PR #121.

### fix(install): harden the installer against seven found gaps

Found by reading `install.sh` and `cli.ts`'s `setup()` end to end. Seven
defects, fixed in the order found:

1. **Update path was broken** — re-running `install.sh` on an already-configured
   install always ended in `helyx setup` refusing the existing `.env` and
   exiting 1. Now detects `UPDATE_MODE`, skips the wizard, and prints how to
   apply the update.
2. **Docker image not version-pinned** — `docker pull` always took `:latest`
   regardless of the resolved `$VERSION`. Now pulls `:$VERSION` with a logged
   fallback to `:latest`.
3. **MCP/hooks not resynced on update** — `helyx mcp-register` existed but was
   never called after a pull. Wired into the new update path.
4. **Misleading "no sudo" on macOS** — the systemd step now checks
   `process.platform` first and says which OS it is.
5. **Silent fallback to `v1.0.0`** — version resolution used to fall back to
   the very first tagged release with no warning if the GitHub API was
   unreachable. Now fails loudly and says why.
6. **`helyx.service` ignored `HELYX_DIR`** — the static template hardcodes
   `/home/%i/bots/helyx`; a custom install directory (which `install.sh`
   itself advertises) got a systemd unit pointing at the wrong path. Now
   template-substituted with the real `BOT_DIR`.
7. **No CLI-level combined restart** — `restart` only rebuilds the container,
   `bounce` only restarts sessions; the combined sequence only existed as the
   Telegram `full_restart` admin command. Added `helyx full-restart`, reusing
   `bounce`'s lease-handling pattern.

PR #114.

## v1.59.0

### feat(sessions): a reboot brings back one session, a restart brings back yours

Every path that started the session half started every project. `tmuxStart`
read the whole `projects` table and nothing narrowed it, so a host reboot, a
code deploy and a recovery button were the same event: fifteen Claude Code
sessions, whichever of them the operator wanted. And a restart could not do
better, because `tmuxStop` killed the tmux session and *then* marked every
remote row inactive — the answer to "what was running" was destroyed by the act
of stopping it.

Two records now answer two different questions. `projects.autostart` says what
a **cold** boot may bring up: `helyx` alone, seeded once and never overwritten
on replay, with the rest started on demand from Telegram. A snapshot in
`host_state`, written by `tmuxStop` **before** the kill, says what a **restart**
must bring back — `bounce`, `full_restart`, `host_restart`, and the `stack_up`
that follows a `tmux_stop` restore exactly the windows that were live when the
teardown began. Cold is told from restart by the host boot id, which is new
after every reboot and stable while the machine stays up.

`decideStartSet` (`sessions/restore-plan.ts`) makes that choice as a pure
function, and never returns the empty set: an empty, missing or undecodable
snapshot falls back to the autostart set, because a restart that brings up
nothing is the 2026-08-05 outage.

Session status changes are recorded durably in `session_state_events`, with the
status being left as well as the one taken — "ended up inactive" and "went from
active to inactive" are different facts, and only the second says a session was
stopped.

Also fixed, one size down: `proj_start` on a host with no tmux server fell
through to `up` and started every project. It now starts the one that was
asked for.

Migration 56 adds `projects.autostart`, `host_state` and `session_state_events`.
It runs from `main.ts` inside the bot container, so **rebuild the bot before
restarting the host daemon** — a daemon that comes up first finds no
`host_state` table.

### fix(sessions): six ways a restart could still bring back the wrong set

Review of the above found the decision module sound and the callers not. A cold
start that brought nothing up recorded the new boot id while keeping the
previous boot's snapshot, so the next attempt counted as a restart and restored
the whole pre-reboot fleet; `up --only` did the reverse, consuming the boot's
cold start so the autostart set never came up at all. The daemon's snapshot
write was unguarded and threw into the command result — aborting `tmux_stop`
before its kill, and reporting a `proj_start` that had already succeeded as
failed. `proj_stop` killing the last window destroys the `bots` session, so the
stopped project stayed in the snapshot and came back. `proj_start` named the
window after the directory while the restore matches on `projects.name`, so a
project added with `--name` was unmatchable.

Both audit updates now lock the row in a CTE before reading the status being
left, `tmuxStop` no longer reports a snapshot it failed to write, and
`transitionSession` states that it needs an autocommit connection.

Known limit, documented rather than fixed: `up -s` (split panes) puts every
project in one window, so the snapshot holds one name and a restart brings back
one project. The daemon never uses `-s`.

### feat(projects): 🧹 Clear context, and a button row that fits

A per-project 🧹 Clear context action sends Escape then `/clear` to the live
session through the existing `tmux_send_keys` path, with its own confirm step
and shown only while the project is active — there is nothing to clear
otherwise. The `/projects` keyboard also stops being a wall of buttons: a
header row, icon-only controls, Stop/Start alone on its row while active, and
⚙️ paired with 🧹 below it.

## v1.58.1

### fix(telegram): stop the shared rate-budget leak, make delivery recoverable

A 2026-09-02 incident investigation (`docs/report/helyx-telegram-delivery-
incident/2026-09-02-report.md`) traced "messages disappear until a lucky bot
restart" back to internal self-starvation of the shared Telegram rate limiter
introduced in v1.58.0 — not a real Telegram `429`. In the observed log window:
0 real `429`s, 43 internal "waiting for a rate-limit slot" timeouts.

`utils/telegram-rate-budget.ts`'s `createLocalAllowance()` ran an
unconditional lease every few seconds regardless of whether anything was
waiting to send, and discarded any unspent local remainder on each refresh —
idle subprocesses alone were draining the shared bucket. Replaced with
on-demand, demand-gated leasing: a lease only happens once a caller has ever
actually called `acquire()` on an instance, and a paced backoff drives
retries while genuinely exhausted instead of a fixed timer.

`pending_replies` gets an explicit `pending/sending/delivered/failed/partial`
state machine (migration v54) plus a bounded periodic recovery worker
(`startPendingReplyRecoveryWorker`), so a reply stuck by the above no longer
needs a bot restart to be retried — before this, `deliverPendingReplies` ran
only once, at bot startup. The Stop-hook path in `mcp/server.ts` now checks
each part's Telegram send result before publishing `turn_closed`, instead of
closing the turn as successful on a failed send.

Inbound `message_queue` rows are no longer marked `delivered = true` before
the downstream MCP notification actually succeeds (migration v55's
`claimed_at`) — before, a fast-rejected notification left the row
permanently `delivered = true` with the message never actually handed to
Claude. `scripts/supervisor.ts`'s unanswered-message rescue no longer
collides with the `(chat_id, message_id)` unique index it was silently
failing against on every attempt.

A follow-up review round (4 independent passes: logic, backend, architecture,
testing-practices) found and fixed two further crash-recovery gaps before
merge: a real process crash (not just a delayed resolution) could still
permanently strand a `claimed_at` or `status = 'sending'` row, invisible to
every recovery path including the ones this same fix added. Also closed a
retry-amplification risk the fix's own dedup removal reintroduced under
sustained DB latency.

flow 065, PR #116, merged as `f3b5111`.

### watchdog: cap idle reminders at 3, edit in place; status: stop editing on clock-only ticks

`tmux-watchdog.ts`'s idle-session reminder (`💤 Xh+, nothing queued`) posted a
new Telegram message every hour indefinitely for a session nobody touched. It
now sends once and edits that same message for reminders 2 and 3, then stays
quiet until activity resumes, instead of accumulating a fresh message every
hour it stays idle. This reminder only ever offers a Stop button — it does
not, and still does not, stop anything on its own.

`channel/status.ts`'s per-turn status tick (8s active / 15s quiet-within-a-
turn) computed its edit-worthiness signature from elapsed/idle milliseconds
at second precision, both of which always advance — so every tick looked
like a real change and spent a real Telegram call, even with nothing else
different. Bucketed to 30s for the signature only (the displayed time stays
precise); a tick with no material change now hits the existing dedup instead
of spending a shared-budget token. Confirmed via live production logs: the
shared rate budget was pinned near-empty for 20+ minutes with real replies
timing out and being lost, while genuinely idle sessions (no open turn)
already sent nothing — the drain was this old per-tick waste colliding with
the new hard ceiling this range's other fix (above) closes at the root.

`4df5176`.

## v1.58.0

### feat(telegram): a shared rate budget, split into priority and background lanes

~10 project `channel.ts` subprocesses all send to the same bot token/chat_id,
and Telegram enforces its rate limit per chat, not per topic — so each
subprocess throttling itself (typing indicator, an 8s status-edit floor)
never stopped combined traffic from exceeding the real per-chat budget once
more than one topic was active. Real replies sat undelivered for 15–30
minutes at a time in production on 2026-08-31, flushed only when an unrelated
bot restart happened to run `deliverPendingReplies`.

`utils/telegram-rate-budget.ts` now leases from a single-row Postgres token
bucket (migration v52) shared across every subprocess, in ~5s batches rather
than per send. `acquireSendSlot`'s wait is bounded by the caller's own
deadline instead of looping forever, and the typing indicator backs off on
429 and drops out entirely in forum mode.

One shared bucket wasn't enough on its own: the typing indicator and
`status.ts`'s own routine sends (the "working on…" message, the elapsed-time
spinner edit, pin/unpin/delete on move-to-bottom) kept competing directly
with real replies for the same pool. The budget was split into two
Postgres rows (migration v53) — a priority lane for `reply` and the rest of
`channel/telegram.ts`, and a background lane for typing and `status.ts`'s
cosmetics — retuned twice against live production traffic (14/6, then
17/3, then 13/7) as each move exposed the next bottleneck. Response-guard
alerts ("Claude thinks 5+ min", "session may be stuck") stay on the
priority lane deliberately: they are telling the operator something is
broken and need the same protection a real reply gets.

The last piece of the same starvation turned out to be `status.ts`'s own
continuation-reopen retry: `maybeReopen` retried a failing reopen on every
~2s activity-monitor poll tick forever, no backoff, no cap, no
single-flight guard — confirmed live on 2026-09-01 retrying every ~8s for
12+ hours straight, each attempt spending a background-lane token shared
across every concurrently-running project. It now backs off exponentially
(5s base, capped at 5min), gives up after 8 consecutive failures, and
single-flights concurrent poll ticks for the same key.

flow 064, PR #115, merged as `ce9b9ce`.

### fix(security): admin authorization was open in one direction and broken in the other

`process.env.TELEGRAM_CHAT_ID` is referenced by six admin-check functions
across `bot/commands/*.ts` but is set nowhere in this deployment. Every
`isAdmin()`-style check had therefore always returned `false`, silently
rejecting every admin-gated button and command — which is what made
"Подтвердить" on the project-stop confirmation appear to do nothing.

Fixing the env var exposed the opposite bug in two more files:
`monitor.ts` and `supervisor-actions.ts` gated their admin-only handlers
with `if (adminChatId && chat.id !== adminChatId)`, and with
`SUPERVISOR_CHAT_ID` unset — a documented, supported "notifications
disabled" state — the `&&` short-circuits to `false` and the deny branch
never runs. Every allowed user could reach `restart_daemon`,
`restart_session`, `stack_up`, `ack`, `pane` (cross-project tmux read) and
`force_deliver` with no authorization check at all. Root cause was six
independent reimplementations of "is this Telegram context the admin"
across `system.ts`, `restart-grant.ts`, `menu.ts`, `monitor.ts`,
`supervisor-actions.ts` and `prepare-restart.ts`; extracted one
`isAdmin(ctx)` into `bot/access.ts` and pointed all six call sites at it —
`prepare-restart.ts` had also never checked the caller was the admin at
all, closed as a byproduct of the shared helper.

Found by `review-security-code` during a full-project review pass.

### fix(security): a Telegram tool's local-path read had no trust boundary

`channel/telegram.ts`'s `sendTelegramPhoto` read any absolute local path via
`Bun.file()` with no allowlist and uploaded it to a caller-chosen chat_id,
reachable through `channel/tools.ts`'s `send_photo` on the per-session MCP
surface — a session steered by attacker-controlled content could be made to
read host-mounted credentials or another project's transcript and
exfiltrate it as a Telegram photo. Confined local paths to the current
project's directory tree or `HOST_PROJECTS_DIR`/`HOME`, using the same
separator-aware path check `scan_project_knowledge` already uses. The
identical, unreachable copy of this bug in `mcp/tools.ts` (never wired up
by `registerTools()`) was removed outright rather than patched.

`reply`/`react`/`edit_message`/`send_photo` also took `chat_id` directly
from caller arguments with no check that it belonged to a chat the bot's
fleet actually manages — one session could address, and combined with the
path bug above exfiltrate to, any chat the bot's single token can reach.
Added an authorized-chat check to `reply`/`send_photo` in both tool
surfaces. Separately, `PermissionHandler.handle()` had two exit paths
(missing chatId, missing token) that returned without ever sending the
deny notification a waiting MCP client is blocked on.

Found by `review-security-code` during the same review pass.

### fix: session lifecycle and data-integrity guards from the same review

`/remove` cascade-deleted a session's DB history with no check on
`session.status`, unlike the inline-button delete path — any user could
wipe a live, still-running session's history out from under it.
`sessions/manager.ts`'s `disconnect()` and `deleteOrphanCliSessions()` ran
a raw `DELETE FROM sessions` instead of the FK-safe cascade helper used
everywhere else; none of the eight tables referencing `sessions(id)` have
`ON DELETE CASCADE`, so a session with so much as one referencing row threw
an unhandled foreign-key violation on ordinary teardown. A third bug fired
a duplicate "session terminated" notification when a second `disconnect()`
raced `markStale()`'s sweep on an already-terminated session.

`channel/poller.ts`'s 5-second delivery-deadline race didn't cancel the
underlying write, so a late-resolving original write and its own requeue
could both land — the same message reaching Claude twice.
`edit_message`'s plain-text fallback ran but its result was never checked,
so a failed fallback still reported success. `channel/index.ts`'s
`shutdown()` always exited 0 on its happy path, discarding the exit codes
its own error callers intended.

Elsewhere: the voice-message dedup pre-check queried on the wrong column
pair, missing the real unique index and surfacing as a hard error instead
of a silent skip. A resume lookup OR'd project-scoped and chat-scoped
memory into one query, letting a different project's more-recent row win
on recency over an older row that actually matched. `tmux-watchdog.ts`
kept polling a permission response against whatever session now owned a
tmux window after a crash-restart recreated it with the same name, because
`WindowState` was never invalidated on a session-id mismatch.
`output-monitor.ts`'s `tailFile` re-read an entire captured-output file on
every 2-second poll for the life of a session instead of tracking a byte
offset — a cost class already fixed once for transcript-tailing but not
applied here. And `checkHungSessions`/`checkContextPressure`/
`sendStatusBroadcast` each joined `active_status_messages` unscoped,
fanning a session with more than one tracked chat out into duplicate rows.

Regression tests were added alongside each of these
(`session-delete-guards.test.ts`, `poller-deadline-settle.test.ts`,
`edit-message-fallback.test.ts`, `channel-shutdown-exit-code.test.ts`,
`status-reopen-backoff.test.ts`, and focused coverage for the tmux-log and
output-monitor fixes).

Found by `review-architecture` and `review-highload` during the same
review pass.

### fix: seven smaller correctness findings from the same review

A same-length content edit to a skill file was never rewritten — the
on-disk comparison used byte length instead of full content.  A session's
"awaiting permission" state was declared but never actually produced,
leaving that branch dead. A redaction pass skipped an overlapping finding
without advancing its cursor to that finding's own end, leaving part of a
later span unredacted. A turn-summary check rejected any operator message
that merely contained a `tool_result` block anywhere, even one carrying
real operator text alongside it. The TTS "auto" pipeline's Russian branch
fell through to an English-only voice when Piper and Yandex both failed
instead of returning no voice. Two cost tables silently mis-priced or
zeroed any unrecognized model id instead of logging and excluding it, and
one of them counted untimestamped entries as always in-window instead of
excluding them from a windowed query. A double-quoted string in
`tmux-log.ts`'s overflow suffix sent `${events.length - 50}` to the user
literally instead of interpolating it.

Also from the same period: the project-stop confirmation dialog said
"Restart" regardless of which command it was confirming; the
restart-confirmation grant TTL was widened from 3 to 10 minutes after 8 of
the last 10 real grants expired unread; a stale forum-topic cache and
three call sites with a silent fallback-to-General (found independently,
after the cache fix didn't explain the operator's continued reports) both
stopped a project's messages from landing in the wrong topic; and the
supervisor's status-broadcast now throttles its Telegram-facing
notification to once per 20 minutes while a problem persists, instead of a
fresh delete+send every 5-minute check indefinitely.

### feat: an idle-session watchdog with a Stop button

`tmux-watchdog.ts` already detected a stalled session; this adds the other
half — a session with no queued message, no turn in progress, and no
pane spinner for 2+ hours gets an alert with a Stop button instead of being
left running silently. It never stops anything on its own: auto-stopping
would need the watchdog to act unattended, which needs a declared standing
grant this project doesn't have today. The button routes through the
existing operator-confirmed `proj_stop` flow instead.

### fix(restart): a fleet-kill fix — split-panes and the tmux server it took down

`proj_start`'s fallback for a missing `bots` tmux session started the
entire project fleet with `-s` (split-panes: every project as a pane in
one window, not a window each). The verification step counts a window per
project, so a pane-mode start reported failure for every project but the
first — a false alarm that got a second `proj_start` pressed. That second
run found the session, and its per-project `kill-window` loop killed the
one window carrying the whole fleet, taking the tmux server down with it.
This is exactly what happened in production on 2026-09-01, needing a
manual `helyx up` to recover. Both `tmux_start` and the `proj_start`
fallback now start windows only; `-s` remains available as a manual `helyx
up` flag.

## v1.57.0

### feat(security): scan the boundary with the external world (A1)

Helyx content leaving for a service the operator does not control — TTS
request bodies, aux-LLM completions, reviewer diffs and reports, non-local
provider calls — was unexamined. A leaked credential in a diff, or an injected
instruction returning from a remote model, crossed the boundary the same way
ordinary content did.

Five crossings now scan through `keryx security check-output --json --target
external` before or after the boundary: `utils/tts.ts` (Yandex, Groq, OpenAI —
falls through to local `piper` on a finding or a scan failure),
`utils/aux-llm-client.ts` (the outbound request and the untrusted completion
coming back; skipped for the local Ollama URL), `services/reviewer-service.ts`
/ `scripts/review.ts` (the diff going out, the report coming back),
`services/provider-service.ts` / `claude/client.ts` (non-local providers), and
`utils/transcribe.ts` (posture, not payload — remote transcription is now an
explicit opt-in surfaced on the status line, not a content scan).

A missing binary, a spawn failure, a timeout, and a parse failure all resolve
to the same "scan unavailable" result, which takes the crossing's own fallback
path rather than blocking it — the gate never withholds what it cannot
evaluate. The operator's own channel — `reply` on `channel/tools.ts` and
`mcp/tools.ts` — is excluded by name, and a structural test fails if a scanner
ever reaches it.

E1 and E2 live in `utils/**`, which the host channel subprocess imports as
well as the container — rebuilding the bot alone leaves an already-running
session on the old code; a full restart is required for this change to reach
sessions already in flight.

flow 063, PR #112, merged as `81487ac`.

### feat(restart): an approval that names the action it approved (A2)

A restart grant authorized *that* an operator had approved something, not
*which* action they had approved — a grant issued for `bounce` could be
replayed against `full_restart`. `authorizeRestart` now binds a grant to the
fingerprint of the specific command it was issued for; a mismatch, a second
use, or an expired grant is refused, and the refusal names which of the three
it was.

Two review rounds found what the implementation had missed on its own. The
gate covered eight restart-capable commands, but only from the consumer side —
four producers (`/projects` → Stop, `rc:kill`, the monitor's container button,
the dashboard) still enqueued gated commands with no grant at all, silently
dead on the branch until `tests/unit/restart-gate-producer-coverage.test.ts`
caught it. The same pass found `authorizeRestart` failing **open**: a payload
that could not yield a fingerprint was waved through as "nothing to check"
rather than refused. A second round then found that the round-one fix for
`cancel` had not been given the same who-is-answering check as `go`, letting
anyone in the admin chat cancel someone else's pending confirmation — fixed in
`40dd721`.

The standing-grant mechanism (`kind: "standing"`, issued via
`scripts/grant-watchdog-standing.ts`) shipped but is held by nothing —
`tmux-watchdog` still only alerts on a wedged session, it does not restart
one, so no autonomous actor holds a standing grant yet.

flow 062, PR #110, merged as `390f7d8`.

### fix: a summariser ceiling the host's own model can make

`SUMMARIZE_MODEL`'s JSON summary was capped at 30s, a number chosen when it
pointed at gemma4:e2b, which made it in 17s. gemma4:e4b — the model this host
runs for everything else — needs 35s warm and about 60s cold, so under that cap
it never produced a slow summary: it aborted into the paid cloud model on every
call, silently, because the whole Ollama block is wrapped in a catch that falls
through.

The ceiling is 90s now, and derived rather than picked: a cold load is 17.2s
before a token appears and 400 tokens run at 9.3 tok/s, so the worst case is
~60s and 60 would have landed exactly on it. The measurements are named
constants beside the number, and a test checks the arithmetic — including that
the request on the wire uses them.

Two callers have a deadline of their own and keep it. `/summarize` stays at 30s,
because an operator is watching a "Summarizing…" message, and the PreCompact
fold gets 4s, because `mcp/server.ts` races it against 15s and no local run can
win that — a bounded attempt that falls through to the cloud beats an abandoned
90s request accumulating per chat per compaction.

Measured against all three readers of `SUMMARIZE_MODEL`, and the small model
turned out not to be simply the faster one: on `/now` (6s, no length cap) e2b
ignores "answer in two lines" and generates 355–469 tokens, so that path had
been silently dead, while e4b answers in 25–37.

### fix: the health analyst no longer files silence as health

`callGemmaForHealth` returned the same value for "looked and found nothing" and
"never got an answer", and `checkGemmaHealth` wrote both as `ok`. The analyst
runs every 10 minutes against Ollama's 5-minute keep_alive, so it is normally
cold, and a cold load is 17.2s against its 15s ceiling — it timed out precisely
on the runs where it had something to report, and reported health. There is a
third state now: `asked`, surfacing as `process_health = 'unknown'` and a
warning line instead of `[gemma-health] OK`.

## v1.56.0

### feat: a local model Claude Code can actually talk to

`/providers` could register any Anthropic-compatible backend, and four were —
all of them cloud. The one model running on this machine could not be selected
at all: Claude Code speaks the Anthropic Messages API and Ollama has no
`/v1/messages` to point at, so the `custom` slot had no correct URL to give it.
Pointing it at `localhost:11434` produced 404s, not a fallback.

There is a translator now, in this repository. `scripts/ollama-proxy.ts` accepts
Anthropic requests on `127.0.0.1` and speaks Ollama's `/api/chat` on the other
side; `utils/anthropic-ollama.ts` is the mapping, kept free of I/O so both
directions are asserted in tests rather than discovered in a session. It is
registered as an ordinary row in `providers` and bound to a project like any
other, so selecting it changes nothing outside that project's own launch.

That last sentence is the whole design. The off-the-shelf routers configure the
machine: one of them was tried here first, wrote `ANTHROPIC_BASE_URL` into the
global `~/.claude/settings.json`, and stopped every Claude Code session on the
host from starting — including the ones belonging to nobody's experiment.
Nothing in this feature reads or writes Claude Code's own configuration, and a
test asserts it.

Three details that are silent when wrong, so each is pinned by a test:
`options.num_ctx` is always sent, because Ollama does not fall back to the
model's own context length and a truncated prompt reads as a model ignoring its
rules; a turn containing a tool call reports `stop_reason: "tool_use"` whatever
Ollama says about why generation stopped, because Claude Code ends its agent
loop on anything else; and a `tool_result` naming an unknown `tool_use_id` is
refused rather than dropped, because a dropped result is a model answering as
though the tool never ran.

Off by default (`OLLAMA_PROXY_ENABLED`), listening on `127.0.0.1:3458`,
heartbeating into `process_health` so `/monitor` shows whether it is up. A model
name this host never pulled — Claude Code picks its own for background work — is
served with the configured default instead of failing, and says so once in the
log.

Measured on this host before shipping, and the result is worth stating plainly:
the translation works and the CPU does not carry it. Claude Code's prompt —
system prompt, tool definitions, MCP tools, injected session context — comes to
about 41 000 tokens against this model's 40 960-token window, and Ollama reads
it at 19 tokens/second. The client times out and retries long before an answer
exists. So the flag stays off, and what is preserved here is the work: on a host
with a GPU this becomes a one-line change against a translation that is already
tested. Numbers in `field-trial.md`.

Specification: `docs/requirements/ollama-provider-2026-08-07/`.

### feat: summarize before Claude Code folds its own context

Claude Code compacts its context when it fills, and Helyx's summariser never ran
at that moment. `forceSummarize()` had one trigger — a session idle for
`IDLE_COMPACT_MIN` minutes with ten or more messages — which a session busy
enough to fill its window never reaches. The fold landed on exactly the sessions
a summary would have been worth having for.

Nothing measured how full the window was, either. The `↓ N tokens` in the status
line is `output_tokens` for the current turn; `utils/transcript-events.ts` says
where it reads it that the input and cache counts are deliberately unused there.
It is the wrong number for this question.

The right one was already in the transcript. Every assistant entry carries
`message.usage`, and the context is `input_tokens + cache_read_input_tokens +
cache_creation_input_tokens` — 611 571 on this repository's own session while
this was written. A supervisor loop reads the tail of each active session's
transcript every two minutes, computes the fraction against a window looked up
from the model, and summarises at 85%.

Not 98%, which was the first instinct. Summarising needs room to happen; Claude
Code folds ahead of the hard limit, so a trigger above that point never fires at
all; and the number lags by a turn, because it is the usage of the last
completed message and the next tool result can add tens of thousands of tokens
before anything measures again.

A session at the threshold *mid-turn* is left for the next tick. The fold is
close, not immediate, and interrupting a turn to talk about it would be its own
defect. A session parked at 87% is one crossing, not one every two minutes — a
high-water mark per session makes it once per crossing.

`PreCompact` is the safety net for what the loop cannot catch: a window that
fills in one step, a large file read or a long test log, where the last
measurement was well under the threshold and the fold is now. It does **not**
block. The hook can refuse compaction, and using that to buy time turns a slow
summariser into a session that cannot continue; both the script and the endpoint
carry their own timeout instead, and every path exits 0. The worst outcome is
the situation before this shipped.

Putting the summary back *after* the fold is deliberately not here.
`PostCompact` and `SessionStart(compact)` are the hooks for it and `/resume`
already covers the manual case, but what belongs in a fresh context is a
separate decision, and these two layers are worth having without it.

### fix: the change that survived the question and not the answer

A permission request arrived as two messages. The first carried the file and
the change, the second carried `🔐 Allow?` and the buttons — one thought split
across a message boundary, and on a phone usually across a scroll. It is one
message now, with the tool line and the change inside it, whenever the rendered
HTML fits Telegram's 4096 characters. The split survives as the fallback,
because Telegram does not truncate an oversized message, it refuses it, and a
prompt that never arrives auto-denies ten minutes later.

The answer was worse than the question. `handlePermissionCallback` rebuilt the
edited message from `ctx.callbackQuery.message.text` — the message stripped of
every entity — and sent it back with no `parse_mode`. A fenced diff was a fenced
diff right up until the operator tapped, and then it was prose that happened to
start with minus signs. The body is now stored as it was rendered
(`permission_requests.rendered_body`, v50) and the answer concatenates it under
a new header, so `✅ Allowed`, `✅ Always allowed`, `❌ Denied`, `⏰ Timeout` and
`⚡ Resolved in terminal` all keep what they are about. A row written before
this shipped has no stored body and falls back to the old plain-text edit rather
than answering with an empty message.

Two things were found on the way. Telegram keeps an inline keyboard when
`reply_markup` is omitted from an edit — which the two-minute "still waiting"
refresh relies on, and which left three live buttons under every already-
answered request; the terminal edits now clear it explicitly. And the fallback
was reachable with nothing to fall back to: it triggered on `previewContent`,
while the message that overflowed could have been built from `descDiff`, so an
escape-heavy change with no preview would have produced an oversized prompt and
no preview to carry it.

The prompt also stops naming the same file two ways in two consecutive
messages — the tool line uses the last two path segments, which is what the
preview header already did — and the three buttons are defined once instead of
once here and once in the tmux watchdog.

Shortening applies to paths and to nothing else, which review caught before this
shipped. `buildDetail` puts the whole tool input in the target slot for every
tool that is not Edit or Write, so the same shortener that turns
`/home/altsay/bots/helyx/memory/db.ts` into `memory/db.ts` turned
`$ rm -rf /var/log/app` into `log/app` — not a shorter way of saying the same
thing, a different thing, and the thing the operator was about to approve. A
Bash command under eighty characters has no change block either, so that
mangled line was the whole prompt. The target is now shortened only for the
tools whose target is a path, and clamped so the head alone always fits a
message, which closes the last case where a prompt could be refused for length
with nothing to split out of it.

## v1.55.2

### chore: the local model the host actually runs

The Ollama default was `gemma4:e4b`, hardcoded as the last fallback in six
places — `config.ts`, the setup wizard's `heavy` preset in `cli.ts`, both
supervisor diagnosis paths, `/now`'s summariser, and `.env.example`. The host
runs `geekom-model-1` now (qwen3 14B, Q4_K_M, 9.3 GB), so the default follows
it, along with the preset's download size, which had been quoting 9.6 GB.

The environment variables are unchanged: `OLLAMA_CHAT_MODEL` and
`SUMMARIZE_MODEL` still win over the default wherever they are set, and an
installation that has `gemma4:e4b` and names it keeps using it. What changes is
what a fresh install falls back to when neither is set.

Documentation follows in the same commit — README's wizard transcript and env
table, and the two model defaults in `docs/dev/onboarding.md` — so the pages do
not start describing a default the code stopped using.

## v1.55.1

### fix: a project directory that matched by prefix, not by boundary

`toContainerPath()` in `bot/commands/project-add.ts` decided whether a host
path belonged inside `HOST_PROJECTS_DIR` or `HOST_HOME` with
`hostPath.startsWith(dir)` — no separator, so `/home/altsay/bots-backup`
matched `/home/altsay/bots` as if it were `/home/altsay/bots/backup`, and the
container path came out aimed at the wrong tree rather than missing. Both
checks now require the boundary itself — `hostPath === dir ||
hostPath.startsWith(dir + sep)` — the pattern `request-guards.ts` already used
for the same class of check.

### fix: the answer that stayed in the status

The operator's report, twice: the status showed part of an answer and
Telegram never got it, so the only way to be answered was to ask again. Five
parallel audits of the previous day and a half found not one cause but a
chain, and the ones that mattered were all introduced by work meant to make
the status better.

The operator's message was landing inside a turn already running.
`getBusyChats` in `channel/status.ts` exempted continuations, on the reasoning
that a continuation is the tail of a step already reported and holding the
next message behind it only trades one silence for another. What it did
instead was hand that message to a session mid-turn: Claude Code folds it into
the turn in flight, answers it in ordinary terminal text, and a turn that has
already called `reply` rarely calls it twice. The answer then existed only in
the status — which, since the transcript reader landed, renders the session's
own prose and keeps it in the closing message. A continuation is busy again
now; the wait it costs is bounded by the idle window that closes it.

A status closed by a reply could come back and take the reply's company with
it. `maybeMoveToBottom` in `channel/status.ts` ran after the await inside
`editWithDrain` without checking whether the state had been closed meanwhile,
and `noteReplySent` had just recorded a message id above the status — so the
move fired anyway: a fresh status was sent and pinned, and the ✅ summary that
had just replaced the old one was deleted as "the old status". Seven of one
hundred and thirty-three moves in a single day ended that way.

A channel could keep painting the status with its reply half dead. The
hard-exit deadline in `channel/index.ts` was chained to the `.finally()` of
graceful shutdown, whose two awaits are `markDisconnected()` and `sql.end()` —
and the reason shutdown runs is usually that Postgres is unreachable. The
deadline never armed, the poller stopped, and the MCP transport and every
status timer kept running while `reply` died on its first query. It fired on
all eight channels at once, on a restart of the stack.

An oversized chunk lost the whole reply. `chunkMarkdown` in `utils/chunk.ts`
emitted a block bigger than the budget on the theory that an oversized message
is Telegram's problem to reject — Telegram rejects it, the send bails, and
nothing is delivered; the model, told only "Telegram API error", restates the
answer as terminal text where nobody sees it. Oversized fences are now carried
across chunks, closed at the cut and re-opened with their info string. In the
`reply` tool handler in `channel/tools.ts`, chunks after the first were sent
with their result discarded, so a partly refused reply reported success; the
pre-mark in `pending_replies` was never cleared on failure, so recovery
skipped it forever; and an empty reply dereferenced `textChunks[0]!` and took
the tool call down — all three fixed alongside it.

The forwarded summary in `utils/turn-summary.ts` — the Stop-hook fallback for
a turn that never called `reply` — was clamped to 3500 characters and sent as
one silent message. It now goes out in as many messages as the answer takes,
and is spoken like a reply of the same length.

And the response guard's re-queue, in `channel/status.ts`, had never once
worked. It re-inserted the operator's question with the original Telegram
message id against `idx_queue_msgid_dedup`, the UNIQUE index on `(chat_id,
message_id)`; every re-queue raised a duplicate key, was swallowed, and
returned false — the operator got the red alert and never the question back.
It now upserts with `ON CONFLICT (chat_id, message_id)`.

### fix: the turn that ended and the dialogue that did not

A session that answers without calling `reply` has its answer forwarded by the
Stop hook — "итог хода" — and that half worked. What did not was the closing:
the status message stayed open, the chat stayed inside `getBusyChats`, and the
poller holds messages for busy chats. The operator read the answer and then
watched their next message sit in `message_queue` until the response guard
happened to look at it, between five and ten minutes later.

Measured on `ml-lab`: message queued at 21:20:30, delivered at 21:23:15, and
what delivered it was the guard's second firing, not anything that knew the
turn was over.

`deliverTurnSummary` now says so, through the only thing that reaches the
channel process from inside the container: `pg_notify('turn_closed_<session>',
'<chat>:<ms>')`. The channel listens for it beside the queue and closes that
turn's status — guard disarmed, `active_status_messages` row gone, chat out of
`getBusyChats`, and the poller woken in the same motion, so the waiting message
goes out immediately.

The timestamp is not decoration. The guard can beat the hook to the same turn:
it unblocks the chat, the poller delivers, a new status opens — and a late
close would tear down a turn that is only just starting. A status younger than
the turn being closed is left alone.

### feat: the reply rule, stated where every session can see it

The rule the whole channel rests on — the operator reads what goes through the
`reply` tool and nothing else — was written down nowhere. `ml-lab` hung on that;
its CLAUDE.md is about models. `shop-frontend` (34 KB of project rules) and
`shop-backend` (10 KB) never mention the channel either, and neither does
the global CLAUDE.md: they work because the model guesses right, which is not a
mechanism. The tool's own description was "Send a message to a Telegram chat" —
true, and no help to a session deciding whether printing the answer is enough.

It is now stated in `channel/reply-rule.ts` and read from there on three
different paths into the context: the MCP server's `instructions`, which the
client puts in the system prompt before the session has read a single file; the
`reply` tool's description; and a note in front of every delivered message,
which is the copy a long turn cannot leave behind.

Composing that message is now `composeDelivery` — pure, and exported, because
the order of its parts is the behaviour while the loop around it needs a
database, a Telegram and a live MCP client to run.

### docs: the pages that described a system that had moved on

Every living document audited against the code, and the drift that mattered was
not staleness but instruction a reader would act on: `guides/mcp-tools.md` gave
`reply` and `update_status` camelCase parameters with an optional chat id when
the schemas are snake_case and `chat_id` is required, and CLAUDE.md gave the
`/reviewers` commands space-separated when they are underscore-separated. The
voice pages still described Yandex-first synthesis reading the reply text
aloud, two releases after the chain began with local Piper and the thing spoken
became a separate recap. README was missing seventeen commands including
`/now`; `docs/restart-problem.md` still said its own root cause was unfixed and
presented as a proposal what had shipped in the commit that added the doc. The
restart command map said nothing about the lease, or about `bun cli.ts bounce`
being the one path that does not take it.

Counts were re-derived from the code rather than from each other: 18 stdio MCP
tools and 19 HTTP, schema v49, 1902 unit tests across 109 files, 55 in the
watchdog suite. Two audit findings did not survive verification and were left
alone — `Skills Toolkit — v1.35.0` names the release the toolkit shipped in,
and `POST /api/sessions/disconnect` has a caller but no handler, so writing it
down as an endpoint would have replaced one error with another.

## v1.55.0

### fix: one restart at a time, and a row that stops lying

`bounce`, `host_restart` and `full_restart` spawned their work detached and
reported success immediately. The row went `done` in about a second while the
work ran for minutes, and the only guard was a check for a row of *the same
name* in `pending` or `processing`. So the window was about a second — and two
differently-named restarts were never excluded from each other at all.

Pressing "🔄 Bounce", watching the panel stop showing it as pending, concluding
it had finished and pressing "♻️ Полный рестарт" ran two `tmux kill-session`
sequences over one session name, each tearing down the windows the other had
just created. Both logs reported success. `/up` through `host-ingress.ts` was a
third door with no check whatsoever, armed exactly when the bot is dead — which
does not stop the daemon, and does not stop it being minutes into a restart.

The guard is a lease, and it is a file rather than a row because of where it has
to hold: `/up` is used when the stack is down, and when the stack is down
Postgres is down with it. A guard that cannot be consulted at the moment it
matters is not a guard. Both spawners run on the host.

Staleness is a timestamp, not a heartbeat — the work is detached and routinely
kills the process that would have to send one. A lease older than the expiry may
be broken by the next taker, which logs that it did: a lease nobody can break is
a stack nobody can restart.

The row stops lying too. The three commands report the work as *running* and
stay `processing` until the detached work closes them, which also closes the
one-second window in the same-name check. A row left open ages out; the
duplicate check now ignores rows older than the expiry.

Two review passes then found four defects in that fix, all closed here. The take
itself was not atomic — `open(O_CREAT|O_EXCL)` then `write` leaves the file
existing and empty between two syscalls, and a reader in that gap unlinks a
lease somebody is taking. It is staged and `link`ed into place now. The
stale-takeover path had its own race, two takers both breaking the same dead
lease. The lease leaked when a spawn failed and when `/up`'s first reply threw.
And a failed restart closed its row as `done`, because neither caller passed the
status `finishRestart` had always accepted.

### fix: four findings from a review of the day's work

`docker restart` was the one step in the admin daemon without a timeout, a line
above a `docker compose up -d` that had one. The command queue is
single-threaded, so a hung dockerd held every later command behind it — in
exactly the situation those buttons exist to recover from.

Review artifacts grew without bound on the scheduled path. Pruning was the
caller's job and only the manual CLI did it; the supervisor's review runs
unattended every fifteen minutes and never swept. It happens in
`persistReviewRun` now, the only place that writes.

`/now` took a transcript of any age. Every other caller of `resolveTranscript`
passes a staleness bound. A topic whose session is stopped or mid-restart still
has yesterday's file on disk, and `/now` read it and answered about work that
ended days ago.

`countedStatLines` was never cleared. It stops one edit being counted once per
poll within a turn; kept across turns it dropped a byte-identical `Added 1
lines, removed 1 lines` — the ordinary shape of a one-line edit — so the
completion notice under-reported a turn that really had edited a file.

### fix: a spoken recap that is not cut off mid-word

The recap ended with `summary.slice(0, 700)`: a count of characters, cut
wherever the count landed. What arrived was a sentence that stopped in the
middle of a word, which reads as a session that died rather than one that had
more to say.

The ceiling is now what a message can actually carry, measured against the
rendered message rather than the raw text — the quote tags, the speaker glyph
and whatever escaping adds all come out of the same 4096, and a cap counted
before escaping is a cap that does not hold. In practice 4056 characters where
it was 700. A cut, when unavoidable, lands on a sentence end.

The audio is what gets divided now, not the text. The recap was cut to fit a
single voice track, which is why the old sender interleaved text and voice; it
goes out whole and collapsed, so only the audio has a duration to respect. A
three-thousand-character recap arrives as one block of text and three tracks.

### feat: a status that says whether anything is still moving

The status answered "how long" and "what did it do". Neither is the question the
operator has, which is *is it still moving* — and a turn thinking for four
minutes rendered identically to one that died three minutes ago.

Three lines, all derived from values already in hand: the age of the last event
in the header, rounded so the edit-suppressing signature is not defeated by a
number that changes every tick, and absent when no monitor can vouch for it; a
subagents line naming who is running, counting an agent that has been spawned
but has not written yet — the moment the status used to go still; and a summary
line, the last tool call stripped of its bullet and label. Both glance lines sit
above the activity quote, which is trimmed from the front, so a busy turn cannot
drop them.

### feat: whisper is told the vocabulary the operator actually uses

Groq's transcription now receives an `initial_prompt` listing the names that
recur in this project's speech. It is not an instruction — whisper uses it to
bias token choice — and it exists because `whisper-large-v3` mangles English
product names inside Russian sentences ("Gemma 4E4B" came back as "гема 4 и 4
by"). Listing them fixes those and tightens the Russian prose around them.

### fix: a test suite that only passed where a `.env` was

`bun test tests/unit/` was green on a developer's machine and red in CI, and had
been red in every one of the last twelve workflow runs — a day of merges past a
gate nobody could read.

`utils/tts.ts` captures its provider credentials in module constants at import,
so whether a provider is part of the voice chain is decided by whatever `.env`
sits beside the checkout. Locally the Yandex step exists and the tests describe a
chain that starts with it; on a clean checkout that step is skipped in silence
and they describe a chain that did not run. The voice chain's credentials are
pinned in `tests/preload.ts` now — fake where the provider should be reachable
and empty where it should not — so a machine with an `OPENAI_API_KEY` gets the
same run as one without.

### fix: a restart that says it worked only when it did

`full_restart` and `bounce` collided with the tmux server: the sequence ran under
a `systemd-run` scope that the bounce itself tore down, so the restart killed the
process carrying it out and reported success on the way past.

### fix: a dashboard that was enabled and never built

Reported with a screenshot: the Mini App open, `Not Found` in it.

The route was fine. The files were not there. `WITH_DASHBOARD` is a *build*
argument, false by default — the dashboard build stages are what take the image
from 256 MB to a gigabyte, and the webapp build is the step that has run a small
host out of memory — and when it is false the Dockerfile creates the dist
directories empty so its later `COPY` still resolves. `ENABLE_DASHBOARD` is a
*runtime* flag, and it was true.

Nothing compared the two. The installer wrote `ENABLE_DASHBOARD` on every fresh
install and never wrote `WITH_DASHBOARD` at all, so an install that answered
"yes" to the dashboard question produced a container built without one. Every
layer then answered correctly on the way to a 404 that meant "no such route",
when the truth was "this was never built". `docker-compose.yml` warns about the
pairing in a comment; the comment was all there was.

Three changes, one for each place it went wrong:

- **The installer writes both**, from one answer, through one function, so they
  cannot drift apart again.
- **A bot told to serve what it has not got says so** — once at startup, at
  error level, and in the browser: `/webapp` answers 503 with the sentence that
  names the flag and the command, instead of falling through to a 404 that
  means something else. The check runs before serving rather than after failing
  to, and is worked out once: only a rebuild can change it, and a rebuild
  restarts the process.
- **The Mini App button is not offered for a page that is not there.** It used
  to be set on the webhook URL alone, knowing nothing about what was built. A
  button that opens `Not Found` is worse than no button: the operator presses it
  more than once.

The default stays `false`. It is right for a small host, and the answer for a
host that wants the dashboard is to say so at install time.

### feat: `/now` — what the session is doing, answered without asking it

Reported by the operator: "я не хочу постоянно писать какой статус и в
некоторых случаях не получать ответа".

Asking was the problem. A question goes through `message_queue`, and the poller
holds a message back while the chat is busy — deliberately, so each message gets
its own turn — so the answer arrives when the turn ends, which is when it stops
being interesting. A wedged session never answers at all. The question the
operator asks most often was the one the system answered worst.

It was never necessary. The transcript already says what the session is doing,
and since the subagent work it says what its subagents are doing too. `/now`
reads that record and answers at once: what was last done and how long ago, how
many tools and files this turn, which subagents are live and what each is doing,
and what it is waiting on — a permission prompt, an open question, working, or
silence. Those four are kept apart on purpose: they mean different things to
someone deciding whether to keep waiting.

Under the facts, two lines from the same local model the supervisor uses for its
health digests — the one thing not in the record is "what is left". It is
allowed to fail: a model that is down costs the two lines and nothing else,
which is why they are last and behind a rule.

The button under the card asks the session itself, and queues through
`message_queue` exactly as a message does. There is deliberately no second
delivery path: the existing one is the only one that respects a turn, and a
question that jumped it would arrive mid-thought and be answered about the wrong
thing.

Pressing `/now` again edits the same message rather than sending another — the
operator presses it when they are impatient, which is exactly when they press it
repeatedly.

Raised in review and fixed: the synthetic `message_id` the button queues under
now carries a random suffix and the insert says `ON CONFLICT DO NOTHING`, so two
presses in the same millisecond cannot collide with the unique index — an
unhandled rejection there would have left the button looking dead. The remembered
card ids expire after `CARD_TTL_MS` rather than being kept for the life of the
process.

`/btw` through `tmux send-keys` was considered and rejected: it races the
operator for the terminal's input, and its answer would have to be told from a
real answer by guesswork.

### feat: a subagent's work reaches the status

The other half of the operator's report. Flow 044 keeps the status alive past a
reply; this gives it something to say while a fan-out runs.

The status reads the session's transcript. A subagent does not write to it: its
record is one directory down, at
`<project>/<session-uuid>/subagents/agent-<id>.jsonl`, with
`agent-<id>.meta.json` beside it carrying `agentType`, `description` and
`spawnDepth`. `resolveTranscript` lists `projects/<dir>/*.jsonl` — one level,
files only — so while a fan-out ran the parent transcript received nothing at
all and the status stood still. Not wrong; motionless, which reads as hung.

`utils/subagent-transcripts.ts` finds them beside the transcript the monitor has
already resolved rather than resolving a second time, ignores any file older
than the turn — a fan-out from yesterday still opens and still reports an end,
the same trap `TRANSCRIPT_STALE_MS` was added for — and follows the three
newest, because thirty agents would be thirty tails and nothing an operator can
read.

Every line carries whose it is: `agentType` when the meta file has one, the
description's opening words cut at a word boundary when it does not, the agent
id when there is neither. Unmarked, a fan-out reads as the main agent editing
two files at once. The marker goes after the bullet rather than over it, because
the bullet is what the renderer and the tool counters key on.

Raised in review and fixed before landing: newest-first alone starved a slow
agent — one that writes rarely fell out of the followed three and its progress
was never shown, which is the motionless status this flow exists to fix, in
miniature. It also made the set flap, and a tail dropped and re-created starts
at offset zero, so its lines arrived twice and its tokens were counted twice. An
agent now keeps its place until its file goes away, and the free slots go to the
newest of the rest.

Round two of the same review added three more, all taken: the cap is clamped
rather than bent when more agents are somehow tracked than it allows; an agent
whose file goes away and comes back resumes from where it was read to, since a
tail re-created at zero would replay every line and count every token twice; and
a subagent's output tokens count into the turn's total deliberately — a header
showing only the parent's would report a fraction of what the turn cost while
three agents ran. It also caught a test that passed with the feature removed,
which is now the sharper assertion it should have been.

The layout is Claude Code's, not this repository's. It is stated in the tests as
assertions, so a change to it fails by name instead of going quietly silent.

### feat: the status survives the reply that did not finish the work

Reported by the operator: an agent replies "запускаю сабагентов" and the topic
goes silent for minutes while it works.

The status message was deleted the moment a reply was sent. `channel/tools.ts`
carried a comment saying this was handled — that `schedulePostReplyCheck` would
notice post-reply activity and open a continuation — and **nothing ever called
that method**. Its only trace in the repository was the comment promising it
would run. Meanwhile the monitor kept running, kept calling `updateStatus`, and
`updateStatus` returned early whenever no status was open, so every line of
post-reply work arrived and was dropped on the floor.

Now: a reply closes the step with the summary it always wrote, and the first
thing the session does afterwards opens the status again. Silence closes it —
`CONTINUATION_IDLE_MS`, re-armed by every line — because a status opened after
a reply cannot wait for another reply to end it.

Three details that are not obvious and each cost something:

- A continuation does not make the chat busy. `getBusyChats()` is what holds
  the operator's next message back until a turn ends; a continuation is the
  tail of a turn that has already answered, and reporting it busy would have
  traded one silence for another.
- A status is not re-opened while the operator has a message waiting. The
  poller is about to open one for the next turn, and two would fight.
- The status moves to the bottom when something lands after it. Pinned means
  findable, not visible; three replies later it is off the screen. Bound to the
  landing, never to the edit — a move is a delete plus a send, and the edits run
  every few seconds.

Raised in review and fixed: the flag marking a status as a continuation was an
instance field set around the `await` inside `sendStatusMessage`, so any other
call landing during that await read it — including the poller opening a real
turn for a *different* chat. That turn would then not hold the operator's next
message and would be closed by the idle window: a real turn quietly behaving
like a continuation. It is a parameter now, and a test opens a turn for another
chat while a continuation is being opened.

The decisions — re-open, close, move — are three pure functions in
`utils/status-continuation.ts`, because each is a question about elapsed time
and forty-five seconds is not a test. `schedulePostReplyCheck` and the comment
that promised it are deleted.

Not yet visible during a subagent fan-out: a subagent writes to its own
transcript, which nothing reads. That is the next flow.

### test: what the MCP door says when it says yes

Flow 036 made the router in `mcp/server.ts` reachable and pinned its refusals,
then stopped and said why: everything past a refusal writes to Postgres or
starts background work. So the door was proved to say no correctly and nothing
at all was proved about it saying yes — and the maintainer's answer to that was
that there should be no dead ends left.

`McpDeps` and `setMcpDeps` are the seam, the fifth of its shape in this
repository after `MediaDeps`, `RunShell`, `TurnSummaryDeps` and
`scheduledReviewDeps`. It carries `sql`, `summarizeOnDisconnect`,
`sessionManager.register`, `pushExpect`, `extractFactsFromTranscript`,
`deliverTurnSummary`, `runQuestionExchange`, and the hook token — which is read
once at module load from a file on the host and had no other way in.

Sixteen tests, over the yeses and over the error exits, because a dead end
would be in the exits: `/health` connected and 503, the probe the host-ingress
daemon arms on; `/api/summarize` accepted and handed on, refused without a
session, and answering rather than throwing on a body that is not JSON;
`/api/sessions/register` registered under the name given and under the
directory's basename when none was, refused without a path, and reporting a
failing session manager as 500 instead of hanging; `/api/sessions/expect`
accepting a numeric id, refusing a string one — channel.ts sends it from a
shell, where everything is a string — and recording a relative project path as
none; `/api/hooks/stop` answering before its background work and handing both
jobs the same paths; `/api/hooks/ask-question` returning the operator's answer
as the hook's decision and 204 when there is none, which is the contract the
terminal depends on.

Line coverage 23.98% → 46.76%.

### feat: a reply carries what it was replying to

Every handler read `message.text` and nothing else, so `reply_to_message` and
`quote` were dropped at the door. The operator would select a few words out of
an answer, ask "а тут как?", and the session received four words with no
subject — the pointing gesture arrived without the thing pointed at.

- `utils/reply-context.ts` extracts both fields and renders them as a block.
  A hand-picked fragment leads and the message it came from follows it: the
  fragment is the act of pointing, and re-quoting the whole message first
  would bury it. Text is capped at 1200 characters and a fragment at 800, so
  a reply to a long answer does not re-inject the whole of it every time.
- Stored in a `message_queue.reply_context` column (migration v49) rather than
  inside `content`. The status line, the short-term memory and the skill hints
  all read the stored content; a quote pasted into it would have shown up as
  the question being worked on. The block is composed at delivery instead,
  beside the other channel notes.
- Carried on every path: connected session, restarting session, standalone,
  photos, documents and voice notes. A file that arrives without a caption
  keeps the reply from the file's own message, not from the sentence typed
  after it.
- The `forum_topic_created` service message Telegram attaches to a topic's
  first post is not treated as a reply — it would have quoted "topic created"
  at the session on every new topic.
### fix: the bot's own reactions no longer log as intruders

The bot reacts 👀 to every message it queues, and Telegram reports that back
as an update whose actor is the bot itself. It is not in `ALLOWED_USERS`, so
it fell through to the access warning and wrote an `access denied` line after
every single operator message. Dropped the same way, without the alarm.


## v1.54.0

### fix: the host door could not see past the first hundred updates

Found by review before this branch was committed, in `scripts/host-ingress.ts`.
A read without an offset returns the *oldest* hundred unconfirmed updates and
never advances on its own, so an outage noisy enough to bury the operator's
`/up` under a hundred messages would have hidden it for ever — silently, in the
one situation the door exists for. The window is now confirmed through its end
when it comes back full and holds nothing for the door, which trades the
stranded chat history for the recovery. A backlog that fits, or one that
carried a command, still costs the operator nothing.

Round two of the same review caught the fix's own bug: once the command was in
`seen`, the next re-read found nothing to do and confirmed the window anyway —
the door would have executed the operator's `/up` and then thrown away the
messages that arrived with it. A window is now judged by what it *held*, not by
what was left to do in it. A read that lands after the bot comes back is
dropped too, since the bot owns the token from that moment and would replay the
same command.

Also in `channel/status.ts`: `lastEditAt` was stamped after the edit returned,
while the comment beside it promised the start of the request. A Telegram call
that spent thirteen seconds in the client's retry loop was charged the throttle
floor a second time — the compounding the comment says it exists to prevent.

### test: the door every MCP call and every hook enters by

`mcp/server.ts` was 8.49% covered — 701 uncovered lines, eighth-largest gap in
the repository — and it could not have been covered. Its router was an
anonymous arrow inside `createServer`, reachable only through
`startMcpHttpServer`, which binds a fixed port (held on this host by the running
container) and can call `process.exit(1)` on the way in.

The router is now `handleMcpRequest(req, res, bot)`, exported. The change is a
move: same body, same route order, one parameter for the `bot` the arrow used to
close over — `transports` was already module-level. It matches the shape of
`handleDashboardRequest` in `mcp/dashboard-api.ts`, which this same function
calls and which flow 040 tests the same way. `isLocalRequest` is exported too.

Covered, and only this: the refusals. Who counts as local, across the whole
172.16–31 bridge range and the IPv4-mapped loopback form; the MCP endpoint
refusing anything outside it, which is the entire boundary in front of every
tool call since no JWT can guard a route the CLI must reach; a session-less GET;
the Stop hook refused from off the machine, refused without its fields, and
refused a transcript path that resolves out of where transcripts live —
`/home/../etc/passwd` is still a string beginning with `/home`; the
ask-question hook refusing a local caller with the wrong shared secret and with
none; and summarization refusing a caller that is neither local nor
authenticated.

The paths that succeed write rows and start summarization in the background.
Reaching them from a unit test would mean reaching the real database, so they
are left for a seam of their own and named here rather than implied.

Line coverage 8.49% → 23.98%. This is the sixteenth and last flow of the
observability programme, and the one that was blocked on a maintainer decision.

### test: what happens to a file after it has been downloaded

`bot/media.ts` was 5.59% covered — 405 uncovered lines — and it is how every
picture, voice note, document and video reaches a session. Its fork in the road
is `deliverMedia`: a file goes either into a CLI session's queue, as a message
carrying an attachment, or into a standalone chat, where an image is inlined
into the prompt and anything else is acknowledged.

That branch has been wrong in a way that mattered. A document arriving as
`image/png` was inlined for one path and not for the other, and one of the two
had no size limit at all, so a forty-megabyte picture went into a request whole.
The decision about *what* may be inlined was extracted to
`utils/media-attachment.ts` and tested there; the code that acts on the answer
was not tested anywhere.

Covered: a picture queued for a session with its base64 and its message id; an
over-large picture queued as a path instead, which is the guard the forty
megabytes walked past; a video queued as a file without its bytes ever being
read; an image inlined into a standalone prompt as an image block of the right
media type; a document acknowledged rather than inlined; an image too large to
inline degrading to the acknowledgement instead of vanishing; and a non-
Anthropic provider getting the acknowledgement rather than a request it cannot
answer. Line coverage 5.59% → 26.76%.

`deliverMedia` now reaches its collaborators through a `MediaDeps` seam
(`setMediaDeps`, which returns the function that puts them back). That is a
production change and it was not the first choice: replacing `memory/db.ts`
through the module registry re-evaluates the graph behind `bot/media.ts` —
which is most of the bot — and left `services/provider-service.ts`
half-initialised for four tests in `reviewer-service.test.ts` and one migration
test that had nothing to do with media. Nine replaced modules and then five
both did it. What a test does to the module registry outlives the test, so the
seam is the honest way in.

### test: the operator's console, against a database that answers and one that does not

`bot/commands/admin.ts` was 3.65% covered. Its handlers are the ones a person
reaches for when something is already wrong, which is the worst possible moment
for one of them to answer with an exception instead of a number.

Covered: pending permissions when there are none and when there are, with how
long each has waited; system status reporting the database as unreachable
rather than throwing — the case an operator hits precisely because something is
broken; permission statistics over a week with no requests, where a percentage
of zero gets written; and the statistics handler showing the typing indicator
before it starts reading.

The database is replaced per test and restored afterwards, never at module
scope: a top-level `mock.module` in this repository leaked into five tests in
other files earlier today, and the containment is the whole difference.

One note kept in the test rather than smoothed away: the first version left the
statistics summary query returning no rows, and the handler threw. That query is
a plain aggregate with no `GROUP BY`, so Postgres always returns exactly one row
— the fake was lying about the world, not the code failing. The row is now
programmed and the reason is written down.

Coverage of the file: 3.65% → 21.46%.

### test: what the watchdog concludes from a terminal

`scripts/tmux-watchdog.ts` reads every session's pane and decides from the text
on it whether to wake the operator — a permission prompt waiting for an answer,
a session stuck in an editor, a credential prompt, a crash. 470 of its 500 lines
were uncovered.

Those decisions are pattern matches over a terminal, the most brittle input in
the system, and this file has been wrong before: a stripper that made a working
session look hung, classifiers that fired on any mention of the word
"permission", a pane parser that failed silently on un-stripped ANSI. A regex
that stops matching costs an operator a session that waits for ever; one that
matches too much costs a notification on every message. Both failures are
silent.

Each detector is now driven over text shaped like the pane it really reads and,
as importantly, over the near-miss it must not fire on: output that merely
mentions permission, a spinner too far up the scroll-back to be current, a
sentence about vim rather than vim itself, a clean exit rather than a crash.
The alert cooldown is tested per kind, and reading the active sessions is tested
including the case where the query fails and the watchdog must keep running
rather than stop watching everything.

One test was written wrong and is kept as written: the development-channel
dialog needs both the warning and the confirmation line, because the warning
alone scrolls past on every start.

Coverage of the file: 6.00% → 18.89%. The remainder is the poll loop, which
shells out to tmux on every iteration.

### test: the two guards in front of the dashboard API

`mcp/dashboard-api.ts` is the largest untested file in the repository — 947
uncovered lines — and the only surface in the system reachable from a browser.
Its dispatcher carries the two decisions that matter before any data is
touched: a JWT check on everything under `/api/`, and an Origin check on
anything that changes state. Neither was tested, so a change that let one
through would have been invisible until somebody noticed data leaving.

Unlike `mcp/server.ts`, none of this needed a port or a refactor:
`handleDashboardRequest` is already a named function taking a request, a
response and a URL.

Covered: a request matching nothing is handed back to the caller, while a
dashboard asset is this dispatcher's own — the first version of that test
assumed the opposite and failing it is how the real contract came to light; no
credentials is 401; a genuine token, signed by the module that verifies it, is
let through in either form, cookie or `Authorization: Bearer`; a malformed
token and one signed with the wrong key are both no token; a state-changing
request from a foreign origin is refused even with a valid token, the same
request from its own host is not, and a GET is not subject to the check at all.

The guards are probed through a route no handler claims, so the tests ask only
what the guards did. The first attempt replaced the database module instead, so
a real handler could run against a fake `sql` — that mock is process-wide and
leaked into five tests in other files.

Coverage of the file: 3.66% → 18.25%. The remainder is the data routes, each of
which needs its own rows programmed; the guards were the part a regression
would have let through silently.

### test: the voice fallback that production has been relying on all day

Every reply over 300 characters is spoken, so `utils/tts.ts` runs on nearly
every message the operator receives — and it has been failing its first provider
on every one of them. `tts: Yandex error` with a 401 appears on each synthesis
in `logs/bot.log`: the key is rejected, the chain falls through to Piper, and
the operator hears the second provider without anything saying so. That fallback
was load-bearing in production and had never been tested. 529 of 560 lines
uncovered.

`synthesize` reaches the world through exactly two doors — `fetch` for the HTTP
providers and the normalizer, `Bun.spawn` for Piper — so both are replaced and
the decisions are driven without a network or a voice model. The Piper stub
reads the output path out of the argv it is given and writes a file there,
because a stub that only reported an exit code would prove the binary was
called rather than that sound came back.

Covered: nothing worth speaking and voice switched off; the chain with Yandex
answering, with Yandex failing into Piper — the path production takes on every
message today — with both failing into the third provider, and with all of them
failing, which is silence rather than a crash; the language order, where English
never asks the Russian-first provider; the guard that discards a normalizer
which answered in the wrong language, written because one once turned
`--build bot` into `--строить бот`; and that whatever Latin the normalizer
leaves is cyrillized before it reaches a voice with no Latin phonemes.

Then the decisions around it: which replies are spoken at all — a reply that is
mostly a fenced code block is not, a diff is not, and a markdown bullet list is
not mistaken for one — where a long reply is cut, and that a rejected upload is
swallowed rather than thrown at a caller whose text has already been delivered.

Coverage of the file: 5.54% → 57.02%.

### fix: a model that answers with nothing no longer becomes the session's record

`memory/summarizer.ts` decides what the system remembers, and 322 of its 390
lines were uncovered. It is also where defect D1 of this programme lived: for
weeks it resolved a host path inside a container, logged `file not found` 4136
times and saved nothing, and a person reading the log by accident was the only
thing that noticed.

Covering it found a second one of the same shape. `summarizeWork` guards its
model call with a timeout and falls back to the raw conversation when the call
throws — but an answer of `""` is not a throw. A model replying with nothing
therefore produced an empty `project_context`: a whole work session recorded as
an empty string, saved without complaint. An empty answer is now treated as no
answer, and the fallback that already existed does its job.

The tests drive the real decisions with the collaborators replaced at the module
boundary — the summarizer takes `sql`, the model client and both memory layers
as imports rather than as parameters, so that is where the doubles go. A `fetch`
stub was the obvious alternative and is worse: the client picks its transport
from the environment, so the stub would cover whichever one the machine happens
to use.

What is covered: too little to summarize, a summary the triage rejects, facts
written as facts beside the summary and a fact too short to keep, project
knowledge with and without a project path, the work-session close including the
fallback above, and the idle timer's lifecycle — set, replaced, cleared —
because a timer left behind summarizes a session that has already ended.

Coverage of the file: 17.44% → 77.67%.

### test: the supervisor's loop inventory is now asserted

`scripts/supervisor.ts` is the highest-risk file in the repository by the
project's own measure — churn × complexity 355 776, first by a wide margin — and
it gained three loops in one day while half of it was untested.

The largest single gap was `startSupervisor` itself: 179 uncovered lines whose
whole content is the inventory — which loops exist, how often each runs, and
whether each holds the daemon open. A loop written and never registered is a
monitor that exists in the source and not in the process, which is exactly the
outage Loop 8 was added to catch, and nothing would have caught it happening
again.

- The inventory is read back by replacing `setInterval` and `setTimeout` for the
  duration of the test: eleven loops, their intervals, their offsets, and that
  every timer is unref'd — the whole of the shutdown story in this module, since
  it has no `clearInterval` anywhere.
- `formatSnapshotForGemma` is tested against the shape the analyst receives,
  including that no section vanishes when its list is empty. A section that
  disappears is a problem the model is structurally unable to see.
- `callGemmaForHealth` and `getLlmExplanation` are tested for what they do when
  the network says no: both degrade rather than throw, because an analyst that
  crashes the loop it runs in is worse than one that says nothing.
- `checkGemmaHealth` and the scheduled review's wiring are driven with a fake
  database and a stubbed transport.

One defect found and fixed on the way: the startup line announcing what is
running listed seven loops while eleven were registered — a log that
under-reports the system is the same quiet untruth this supervisor exists to
catch.

Coverage of the file: 52.03% → **75.60%**, measured on this branch alone in a
git worktree. The same run against the working tree reads 73.66%, because the
tree carries another session's uncommitted loop, which has no tests and is not
part of this change — worth stating rather than quoting whichever number
flatters the result.

### fix: the quality gate stopped judging by a stale number

Three untruths, measured on 2026-08-05.

The gate imported `coverage/coverage-summary.json` and nothing regenerated it,
so every run since 2026-08-04 judged the project on that file. Regenerating it
moved the reading from 30.13% to 36.25%: four days of work invisible to the
thing that exists to see it.

`tests` reported `missing` while 1540 tests passed. Not a broken configuration —
health wants a project-scope report, and the newest artifact is normally written
by the post-commit hook, which runs a *changed*-scope selection. It was reading
the wrong run, not no run.

And the figures this programme had published were estimates. Uncovered counts
were derived from file length × uncovered fraction; lcov has exact ones and they
differ by hundreds of lines per file. The earlier headline of 47.90% was Bun's
text-reporter aggregate over loaded files, where the lcov record — the one the
gate imports — answers 36.25%. The gap to the floor is larger than was
published, not smaller.

- `bun run health` runs coverage, then a project-scope test report, then the
  gate. The order was the defect, so the fix is a sequence with a name.
- `scripts/coverage-summary.ts` is the bridge the whole reading rests on and had
  no test. It now has one, including the arithmetic that matters: totals are
  summed across files, never per-file percentages averaged, which would let a
  covered three-line file cancel a thousand uncovered ones.
- `docs/requirements/io-layer-coverage-2026-08-05` carries the exact figures and
  states the correction rather than quietly replacing the numbers.
- The 2026-08-03 programme note, which still called the coverage work blocked on
  a fixture that has existed for days, is superseded through
  `keryx memory supersede`.

### feat: a review that starts itself

Nothing started one. `scripts/review.ts` ran when a person typed it, and
`.git/hooks/pre-push` runs the security guard and nothing else — so the moment a
review is most valuable, a branch that has stopped changing, is exactly the
moment attention has moved on.

Loop 11 checks every fifteen minutes and runs the pipeline when the current
branch's diff has changed and then stayed still for one pass. Two identical
hashes is what "settled" means, and at that interval it is a quarter of an hour
of quiet — the difference between reviewing a branch and chasing one mid-edit.
The default branch is never reviewed: a merge has already happened and a review
of it is archaeology.

Deliberately not a git hook. `REVIEW_TIMEOUT_MS` is ten minutes; a `pre-push`
that can hold a push for that long is disabled within a week, and then nothing
runs at all. This observes the work instead of standing in front of it — it
writes an artifact and posts one message, and it cannot block a push, a commit
or a container.

The decision is a pure function with a named reason for every answer, so the
rules are testable without a repository, a database or a reviewer. State lives
in `bot_config`, because the supervisor restarts often and in-memory state would
re-review on every restart; the in-flight flag is cleared even when a review
throws, or the loop would never run again.

### fix: a reviewer that cannot review no longer reads as available

Three failures of one thing, all of them live and all of them measured on
2026-08-05.

The question was wrong. `getReviewerStatuses` asked Codex `codex login status`,
which answered `Logged in using ChatGPT` while every `codex exec` was refused
with `You've hit your usage limit … try again at Aug 11th, 2026`. `/reviewers`
would have shown a green tick for six days against a reviewer that could not
review.

Nobody asked it. The only caller was the `/reviewers` command, so a dead
reviewer announced itself inside the review you had just asked for.

And the failure was misfiled. `classifyCodexFailure` matched
`rate limit|quota|too many requests`; Codex says **usage limit**, which is none
of them, so every round that day recorded `failed (exit 1)` — true, and
useless.

- The classifier learns Codex's own wording, and carries the reset time through:
  `limit until aug 11th, 2026 5:49 pm` rather than an exit code.
- Availability is answered by evidence. `lastOutcomeByReviewer` reads what each
  reviewer actually did in the newest run artifact, and a reviewer whose last
  real run failed is unavailable whatever its login says.
- `ReviewerStatus` gains `probed`. A backend with no probe and no recorded run
  is a third state — `/reviewers` renders it ⚪ — rather than a green tick
  meaning "nobody asked".
- Loop 10 checks every 30 minutes and alerts on **transitions**: a reviewer down
  for six days is one alert, not two hundred and eighty-eight. A balance below
  the floor counts as down, and re-arms only above floor plus margin so a
  balance at the line does not alternate.

### feat: a review leaves something behind

`scripts/review.ts` ran every reviewer, printed the reports to a terminal and
exited. The structure it discarded would have serialized directly, and the
receiver for it already existed — `keryx memory ingest --from-review <path>` is
in the memory module's CLI surface and nothing here had ever produced a file
for it.

What that cost, repeatedly and recently: a second review of a branch cannot
know what the first said. One flow in this programme went three rounds, and
nothing but a chat log records what rounds one and two claimed or which of it
turned out to be wrong.

Every run now writes `logs/reviews/<stamp>-<branch>/run.json` and `report.md`.
Truncation is recorded as a flag rather than left inside an error string, an
unavailable reviewer is part of the record rather than omitted, and a run in
which every reviewer failed is kept too — it is the case where nobody read the
change. Artifacts are pruned by age and count, except the newest run of each
branch, which is exactly the review nobody can reconstruct from memory.

The console contract is unchanged and now testable: `reviewConsoleLines` holds
the shape `CLAUDE.md` depends on, including the bare `SELF` line, and the
artifact path goes to stderr so nothing reading stdout can be confused by it.
Persistence happens after printing and cannot fail the review: an unwritable
directory warns and returns null.

One measurement worth writing down: fed the first artifact to
`keryx memory ingest --from-review`, it exits 0 and creates a "lesson" per
heading line — eleven of them out of an eight-line header. The sender existing
was only half the problem; the two formats have never met, and aligning them
belongs to whoever owns the ingester.

### feat: something reads what the bot says about itself

The supervisor runs ten scheduled checks. They read Docker, `message_queue`,
`sessions`, `active_status_messages` and `process_health`. None of them read
`logs/bot.log`, and on 2026-08-05 three separate repeating defects were live in
one day of it — a voice pipeline failing its first provider on every message, a
fact extractor logging `file not found` 4136 times, and the bot's own reactions
logging as an access violation. All three were found by a person reading the
file while looking for something else.

Loop 9 reads what has been appended since its last pass and applies two rules,
each of which exists because the other cannot see its case:

- **Volume** — one message crossing a threshold inside a rolling window. This is
  the 4136 case: nothing new about any of them, and nobody told.
- **Novelty** — an error-level message not seen before, reported on its first
  occurrence whatever the count. This is the leak that never gets loud enough
  for a threshold, and it is what would have caught the Yandex 401 on the day it
  started rather than weeks later.

Having been reported as new does not exempt a message from later being reported
as a flood: "this error exists" and "it is now constant" are different
sentences and the operator is owed both.

Reading is incremental through `TranscriptTail`, the reader written for the
status monitor, which already handles a line whose newline has not arrived yet
and a file that was truncated or replaced. The window is in memory and resets
with the daemon: an alert about errors that stopped an hour ago is noise, and
the file remains the record.

The watcher reports its own blindness. Two consecutive failures to read the log
raise one alert of their own — a monitor that stops working quietly is the
defect this loop exists to remove, and it is not allowed to become one.

### fix: one answer to which containers exist

The supervisor asked Docker twice. `sendStatusBroadcast` ran `docker ps -a`,
with a comment explaining that without `-a` a crashed container does not appear
as broken — it vanishes, and a vanished container is indistinguishable from one
that was never there. `collectSystemSnapshot`, thirty lines away and feeding the
health analyst every ten minutes, still ran `docker ps`: the analyst was asked
to judge system health from a list that structurally could not contain a dead
container, and, having no ownership filter either, from one that could contain
somebody else's.

The fix is not the missing flag. Two call sites answering one question with two
commands is what let them drift, so the question moved: `listOwnedContainers` in
`utils/supervisor-status.ts` runs the command, applies the ownership rule and
classifies each container, and the two consumers now differ only in how they
render it — coloured lines in HTML for the operator, plain text for the analyst.
`RunShell` moved there with it rather than being declared in both files.

One behaviour change beyond the flag: an unreadable listing reaches the analyst
as `unavailable` instead of as `no containers`. A dead daemon and an empty host
are not the same state, and the broadcast has distinguished them since the flow
that made the red state reachable at all.

### fix: the transcript the hook reports, and the one the bot can open

A Claude Code session runs on the host and its Stop hook posts
`/home/<user>/.claude/projects/<slug>/<id>.jsonl`. The bot reads that report
from inside a container, where the same directory is mounted at
`HOST_CLAUDE_CONFIG` and `/home/<user>` does not exist. Both consumers took the
path literally, so neither had ever worked in a container deployment.

- `extractFactsFromTranscript` logged `file not found` and returned — 4136
  times in the current `logs/bot.log`. Not one fact has been extracted from a
  transcript since the hook was wired up.
- `deliverTurnSummary` threw on the read and returned. Its failures are silent
  by design — "a courtesy at the end of work that already succeeded" — so it
  left no trace of never having run at all.

`localTranscriptPath` in `utils/transcript-locate.ts` re-roots a host path at
whatever `claudeConfigRoot()` resolves to, carrying only the segment after
`/.claude/` and rejecting one that contains `..`: the incoming path was
validated by the caller and the derived one is not validated again. The
session-end extractor falls back to the existing `resolveTranscript` scan, which
matches on the `cwd` each transcript declares; the per-turn summary gets the
cheap translation only, and attempts it just once, after a real read failure —
on the host the first read succeeds and nothing else runs.

### fix: a deleted forum topic stopped being an invisible failure

The keryx topic was deleted from the client, and nothing in the system noticed.
Telegram does not reject a send into a deleted topic — it accepts the message,
drops the thread and files it in General — so the project's `forum_topic_id`
stayed live in the database while every answer went to the hub, without one
error line to say so.

- `validateTopicExists` probed with `sendChatAction`, which Telegram answers
  `ok` for a thread id that never existed — confirmed against `999999`. Every
  topic validated, so `/forum_clean` reported "all valid" and could never clean
  the one case it exists for. It now sends a real probe and reads the answer
  Telegram gives honestly: a live topic echoes `message_thread_id` back, a
  deleted one does not. The probe is deleted either way, including when it
  lands in General.
- Every channel send goes through `telegramRequest`, so that is where the miss
  is caught: a reply that asked for a thread and came back without it (or with
  a different one) now logs at error level naming the topic and where the
  message actually landed. The send still reports success — Telegram delivered
  it, and failing it would make the channel resend a message that exists.

## v1.54.0

### fix: the installer was shipping a three-month-old checkout

`install.sh` resolves its version from the GitHub API's `releases/latest`,
and releases had stopped at v1.47.0 on 2 May while six tags shipped past it.
Every `curl … | bash` from the README cloned v1.47.0 and then pulled the
`:latest` image built from v1.53.0 — current image on May sources and a May
`docker-compose.yml`.

- Releases now exist for v1.48.0, v1.49.0, v1.52.0 and v1.53.0, created in
  ascending order with the latest pointer set explicitly, so the API answers
  with the tag that was actually released.
- No source change: the defect was entirely in what the repository had
  published about itself.

### fix: name the bot image instead of deriving it from the directory

The `bot` service had no `image:` key, so Compose derived the name from the
project — which is the install directory. The default `~/helyx` produces
`helyx-bot` and matches what `install.sh` tags after pulling;
`HELYX_DIR=~/my-bot`, which the README documents, produces `my-bot-bot` and
silently discards the 1.3 GB just downloaded in favour of the local build the
pull existed to avoid. `HELYX_IMAGE` overrides the name.

### fix: clear the 36 dashboard eslint errors

Held back in v1.53.0 because they are react-hooks correctness rules that need
the UI exercised rather than reasoned about. Both apps were driven end to end
in a browser against the live API for this change — the dashboard across all
nine routes, the Mini App across every tab.

- `Date.now()` out of render behind a `useNow` hook (three sites); the
  latest-ref write in `useEventStream` moved into an effect.
- Four fetch effects no longer set state synchronously, and each carries a
  `cancelled` guard — which also closes a real bug where a slow response for
  a previous session or filter could land on top of a newer one.
- 18 `any` replaced: `errorMessage()` for `catch (e: any)`, stale
  `(api as any)` casts dropped, `window.onTelegramAuth` declared.
- `main.tsx` no longer defines the component it mounts, restoring fast
  refresh. Two unused bindings removed.
- Health score 37 → 57, findings 301 → 265.

### docs: changelog and roadmap catch up

The changelog had stopped at v1.46.0 while README's "Recent Changes" pointed
readers straight at it; v1.47.0 through v1.53.0 are now written up. The
roadmap's Planned section claimed `.github/workflows/e2e.yml` was committed
and waiting on three repository secrets — that file was deleted in `5bab380`,
and the entry now describes the decision the work actually needs.

## v1.53.0

### fix: keep tmux alive across admin-daemon restarts

Restarting `helyx-admin` killed every CLI pane. The tmux server inherited
the service cgroup, so systemd's control-group kill took the whole session
down with it, and Telegram messages piled up in `message_queue` with
nothing left to consume them.

- tmux server now starts in its own transient systemd scope
  (`helyx-tmux.scope`), outside the service's control group.
- `helyx up` matches window names exactly. The prefix-resolving
  `has-session -t sess:name` matched `goodai` against the existing
  `goodai-base` window, so that project was never started.
- `helyx up` moved from `ExecStartPre` to `ExecStartPost` — running it
  first spawned a second admin-daemon before systemd started its own.
- The stuck-queue restart button passes `projectId`, not `sessionId`;
  `enqueueRestart` threw "project not found" on every click.

### feat: eslint pass — the required signal health thought was running

`keryx health` listed eslint as a required source and had been reporting
it "skipped": there was no config and no lint script, so score 87 rested
on complexity alone.

- Flat config with js + typescript-eslint recommended. Four deliberate
  severity choices: `no-explicit-any` warns (213 exist), `no-empty` allows
  an empty catch (how this codebase says "best effort, never fatal"),
  `no-control-regex` off (the bot parses tmux panes and ANSI output),
  `no-useless-escape` warns (removing the backslash in
  `[a-zA-Z0-9._\-\/~^:]` turns the path-traversal guard into a
  SyntaxError).
- Errors outside `dashboard/` went 57 → 0. Two defects the pass surfaced
  are fixed: `supervisor.ts` captured the tmux pane in `checkStuckQueue`
  and never put it in the alert, and `channel/status.ts` matched
  `[·●⏳🔄⎿]` without the `u` flag, so the surrogate-pair emoji matched
  half-characters.
- The dashboard keeps 36 errors from its own nested config, nearly all
  react-hooks correctness rules. They stay visible rather than silenced —
  changing them safely needs the UI exercised.

### feat: wire tests and coverage into the quality gate

Health had six sources configured and was reading two. Tests read
"missing" and coverage read "missing", so a project with 284 passing tests
scored as though it had none.

- `keryx test run` normalizes the project's own runner. This matters: the
  built-in fallback runs a bare `bun test`, which would pull in the
  Playwright e2e suite.
- `scripts/coverage-summary.ts` bridges Bun's text/lcov output to the
  Istanbul `coverage-summary.json` health reads — lines.pct per file plus
  a total, not a pretend Istanbul report. `test:coverage` produces it.
- First honest reading: 15.71% line coverage over the 74 files the unit
  tests touch, against a soft floor of 60. Gate is WARN on coverage
  rather than FAIL on a regression that was really just the lights coming
  on; the baseline was re-recorded, since the old one was taken while four
  of six sources were silent.

### refactor: split registerTools into one function per tool family

`registerTools` was a single ~750-line function and the most complex thing
in the codebase — cyclomatic 145, in a file that is also the fourth-highest
hotspot by churn × complexity.

- `TOOL_DEFINITIONS` becomes a module constant; the list never depended on
  session state, yet it was rebuilt on every ListTools request.
- Case bodies move verbatim into `handleTelegramTool`, `handleMemoryTool`,
  `handleSkillTool` and `handleCuratorTool`. Each returns `null` for a name
  it does not own, so the dispatcher chains them and falls back to the same
  "Unknown tool" text the default case produced.
- `channel/tools.ts` drops from cyclomatic 145 to 80.

### chore: metaproject re-init on keryx 345eaa5

Modules 8 → 9 with `security` joining (scanning, redaction, guardrails,
audit; advisory mode, so the pre-push guard warns and never blocks).
`keryx update` could not have added it — its backfill is written for the
`tasks` module only, so a workspace initialized before `security` existed
would have skipped it silently, forever. Graph, wiki, testing context and
health artifacts refreshed in the same pass.

## v1.52.0

### feat: per-project provider and model switching

`/providers` registers an Anthropic-compatible endpoint (GLM / Kimi /
DeepSeek / OpenRouter presets, or Custom); `/projects` → ⚙️ picks provider,
then model, and restarts that project. A project with nothing configured
behaves exactly as it did before the feature existed. See
`docs/providers.md`.

- Security-critical launch fix: `run-cli.sh` unsets `ANTHROPIC_API_KEY`
  before launching a third-party provider. helyx `.env` sets that key and
  `run-cli.sh` loads it with "only if unset" semantics, so without the
  unset a project `.env` cannot override it and the real Anthropic key is
  sent to the third-party endpoint.
- Providers are asked for their own model list, refreshed on demand; the
  Anthropic default list is refreshed from the Claude session. A ~320-model
  OpenRouter list no longer bursts Telegram's 4096-char limit — truncated
  and sorted free-models-first.

### feat: verbatim replies with a separate spoken recap

The Telegram message is the model's text unchanged. A summarized recap
(≥ 200 prose chars) is generated only for voice and collapsed behind a
show-more blockquote.

### fix: guard no longer eats the question; commands stop stranding steps

- When the response guard gives up on a turn, the unanswered question is
  put back in the queue instead of dropped.
- Issuing a slash command mid-flow cancels the input step that was
  waiting; pending scopes moved from chat-level to `chat_id:thread_id`, so
  forum topics stop interfering with each other.
- Fixes: the OpenRouter preset pointed at the wrong protocol;
  `/providers` and `/projects` registered for group chats; the Stop hook is
  no longer registered from ephemeral checkouts.

## v1.51.0

### feat: deployment profiles and prebuilt images

- `HELYX_PROFILE` = `minimal` | `local` | `full`; the `minimal` wizard asks
  five questions instead of roughly fifteen.
- Dashboard gated at build time and runtime via `ENABLE_DASHBOARD`. The
  default is deliberately asymmetric: an `.env` written before the flag
  keeps its dashboard, and only a fresh install writes `false`.
- `.github/workflows/publish.yml` publishes prebuilt images on GHCR and
  `install.sh` pulls instead of building locally.
- Unattended install path: `helyx setup --profile=minimal … < /dev/null`
  completes with stdin closed; setup refuses to overwrite a live `.env`
  without `--force` and never touches running services unattended.

### fix: image layering — 3.13 GB → 1.27 GB

A single `chown -R` was creating a 905 MB layer. The dashboard's real cost
turned out to be build *memory*, not bytes: a dashboard-off build completes
under a 256 MB / 2 CPU builder where the full build OOM'd at 512 MB.

Also in this release: five requirement packages that had shipped more than
they claimed were re-verified against the code and restated. The one
deviation found — tmux log path hardcoded instead of derived from
`BOT_DIR` — was fixed.

## v1.50.0

### feat: session context injection

On CLI restart, the first delivered message includes a prior-context block
(LLM summary, with raw messages as fallback). The guard key
`sessionId:clientId` resets on every new Claude Code process. Fail-open:
DB errors are logged and skipped.

### fix: restart control reform

- `checkHungSessions` and `checkStuckQueue` no longer auto-restart; both
  use the unified dedup key `session_problem:<project>`, and alerts include
  the pane tail and spinner detection.
- `enqueueRestart()` is the single idempotent entry point for all
  `proj_start` commands; a double-press returns "⏳ уже в очереди".
- `forwardStuckMessages` is callable per-project from the supervisor-actions
  callback `sup:force_deliver`.
- Alerts auto-resolve: the message is edited to ✅ after two consecutive
  clean ticks (60 s) and the inline keyboard is cleared.
- `run-cli.sh` restart cap escalates to Telegram after
  `MAX_RESTARTS_IN_WINDOW` (default 3) restarts in `RESTART_WINDOW_SECONDS`
  (default 300 s), writes a marker file and exits the loop.
- tmux audit daemon (`scripts/tmux-session-logger.ts`): structured JSONL
  log of session/window lifecycle events, periodic snapshots, `--query` CLI
  for post-mortem, started by `admin-daemon`.

## v1.49.0

### feat: supervisor overhaul

- Smart status broadcast — edits the message in place (silent) when
  healthy; delete + send (notification) only when a stuck queue or a 🔴
  docker container is detected.
- Stuck-queue auto-recovery — `checkStuckQueue` triggers `proj_start`
  before alerting; manual buttons appear only if auto-recovery fails.
- `/supervisor` command — on-demand status from anywhere, not just the
  supervisor topic.
- Acknowledge button — "🔕 Тишина 30м" on all alerts; the ack is stored in
  `admin_commands` and the supervisor checks the DB each loop, staying
  silent for the window.
- Escalation — after 30 min of repeated failures, hung channel processes
  are killed (`pkill bun channel.ts`) before `proj_start`, and a
  "🚀 Bounce бот" button is added on failure.

## v1.48.0

### feat: send_photo MCP tool

New tool on both stdio and HTTP transports; supports a public URL and a
local file via multipart upload, with forum-topic routing in the stdio
transport.

### feat: status intelligence

- Smart response guard — 3-state Claude activity detection: silent re-arm
  (< 90 s), soft note (long thinking), alert + delete status (stuck).
  Replaces the single generic "no reply" message.
- Status heartbeat — one 15 s interval replaces the separate 1 s spinner
  and 10 s pane timers; each new user request starts with a clean status
  message (delete → send instead of edit-in-place).

## v1.47.0

### feat: public release

The repository is open-sourced: personal references scrubbed from code,
changelog and UI strings, and `/quickstart` translated to English.

- Generated developer docs (`docs/dev/`) — onboarding, architecture,
  modules, API reference, data models, via the autodoc pipeline.
- Release materials (`docs/release/v1.47.0/`) — press releases, developer
  and user descriptions, platform posts (EN + RU).

### fix: fail-closed admin check and graceful degradation

- `isAdmin()` is fail-closed: `/system` and admin callbacks deny access
  when `TELEGRAM_CHAT_ID` is not configured (previously fail-open).
- `recall()` degrades gracefully when Ollama is unreachable —
  `embedSafe()` returns null instead of throwing, recall falls back to
  recency sort, and `remember()` proceeds without an embedding, so no data
  is lost.
- `admin-daemon` processes commands sequentially: `LIMIT 1` with
  `FOR UPDATE SKIP LOCKED` instead of concurrent `setImmediate` dispatch,
  eliminating out-of-order execution.
- `setMyCommands` runs in both webhook and polling modes; previously bot
  commands were only registered on the webhook path.
- Menu dispatch errors surface as `⚠️ /cmd failed: reason` instead of a
  silent drop.
- The bounce path uses a portable bun binary —
  `Bun.which("bun") ?? process.execPath` replaces a hardcoded path.

## v1.46.0

### feat: /model fetches live model list from Anthropic API

`/model` now calls `GET /v1/models` on the Anthropic API and shows the actual
available models as inline buttons instead of a hardcoded list. Display names
come from the API (`display_name` field). Current model is marked with ✅.

### fix: /menu Back button — ignore "message is not modified" error

Telegram rejects `editMessageText` when the content hasn't changed (e.g. on
double-tap or duplicate webhook delivery). Added `ignoreNotModified` helper
so Back and group-nav taps are idempotent and never surface a GrammyError.

## v1.36.0

### feat: /menu — grouped command navigator + /system control panel

**`/menu` — two-level inline command navigator**

Replaces the flat 40-item Telegram command list with a grouped inline panel:
- Level 1: 8 category buttons (Session, Memory, Projects, System, Stats, Tools, Codex, Forum)
- Level 2: commands within the category as buttons — tap to run immediately
- Commands that require arguments (remember, recall, forget…) auto-prompt via existing handler logic
- ◀️ Back button returns to categories

Telegram command autocomplete (`/`) trimmed to 12 most-used commands; everything else accessible via `/menu`.

**`/system` — system control panel**

Inline panel for full system management from Telegram:
- ▶️ Start / 🛑 Stop tmux sessions
- 🔄 Bounce — full session restart (helyx bounce via admin-daemon, spawned detached so the daemon survives kill-session)
- 🐳 Restart bot — restarts the helyx-bot Docker container
- ⚡ Kill channels — kills all channel.ts MCP subprocesses so they respawn with updated code
- Admin-only (TELEGRAM_CHAT_ID guard)

**admin-daemon: new commands**
- `bounce` — runs `helyx bounce` detached
- `channel_kill` — `pkill -f "bun.*helyx/channel.ts"`

**fix: setMyCommands reliability**

Moved `setMyCommands` from `createBot()` to `main.ts` after `bot.init()` — previously it ran before auth was confirmed and silently failed on startup.

## v1.35.0

### feat: Skills Toolkit — Phase B / Skill Curator (#33)

Weekly cron job that reviews `agent_created_skills` and applies lifecycle
transitions: auto-pin frequently-used, auto-archive stale, queue
consolidate/patch for human approval. Uses an aux-LLM separate from the
main session so the Anthropic prompt cache stays untouched.

- New module: `utils/curator.ts` — selection, prompt building, action
  dispatch with markdown-fence-tolerant JSON parsing.
- New table: `curator_runs` (v26) — per-run timing, counts, cost.
- New table: `curator_pending_actions` (v27) — human-approval queue
  with 24 h expiry.
- `scripts/admin-daemon.ts` — cron registration + post-run Telegram
  summary; `lastCuratorRun` persisted via `MAX(curator_runs.started_at)`
  so a daemon restart inside the firing window does not double-fire.
- Telegram inline buttons `[Approve] / [Skip]` for consolidate/patch
  proposals (`bot/callbacks.ts`); auto-applied: pin, archive.
- New env: `HELYX_CURATOR_CRON`, `HELYX_CURATOR_PAUSED`,
  `HELYX_CURATOR_ARCHIVE_DAYS`, `HELYX_CURATOR_PIN_USE_COUNT`,
  `SUPERVISOR_CHAT_ID`, `SUPERVISOR_TOPIC_ID`.
- New prompt: `prompts/skill-curation.md` (was a TS constant).

## v1.34.0

### feat: Skills Toolkit — Phase C / Autonomous Skill Creator (#32)

After a multi-step success, the agent can distill the workflow into a
reusable SKILL.md via aux-LLM (DeepSeek default; Ollama / OpenRouter
fallback) and persist it to `agent_created_skills` in postgres. A
Telegram approval message gates the transition from `proposed` to
`active`; on `[Save]` the skill is materialized atomically to
`~/.claude/skills/agent-created/<name>/SKILL.md` so Claude Code's
native loader can find it.

- New modules: `utils/skill-distiller.ts`, `utils/aux-llm-client.ts`,
  `utils/skill-approval.ts`.
- New MCP tools: `propose_skill`, `save_skill`, `list_agent_skills`.
- New tables: `agent_created_skills` (v24), `aux_llm_invocations` (v25).
- Validator returns non-blocking warnings when the LLM-generated body
  contains `!\`cmd\`` tokens; warnings surface in the approval message.
- Telegram inline buttons `[Save] / [Reject] / [Edit name…]`
  (`bot/callbacks.ts`); rename uses the existing pending-input flow.
- New env: `HELYX_AUX_LLM_PROVIDER`, `HELYX_AUX_LLM_MODEL`,
  `DEEPSEEK_API_KEY`, `CUSTOM_OPENAI_BASE_URL`, `HELYX_OLLAMA_URL`.
- New prompt: `prompts/skill-distillation.md` (was a TS constant).

## v1.33.0

### feat: Skills Toolkit — Phase A / Inline Shell Expansion (#29)

Skills can now embed `!\`cmd\`` tokens that resolve to shell output at
load time, eliminating one tool-call round-trip per dynamic dependency.
A new `skill_view` MCP tool loads skills with inline shell
expansion, falling back to the native loader for skills without tokens.

- New module: `utils/skill-preprocessor.ts` — regex match + spawn +
  index-spliced replacement (handles duplicate identical tokens
  correctly) with explicit env allowlist (PATH/HOME/LANG only — no
  inheritance of `DEEPSEEK_API_KEY` / `DATABASE_URL` etc.).
- Sandbox: 5 s per-command timeout with SIGTERM → 500 ms grace →
  SIGKILL fallback; concurrent stdout/stderr drain so >64 KB outputs
  don't deadlock the pipe; 4096-char output cap.
- New module: `utils/skill-handlers.ts` — shared `skill_view` handler
  for both `channel/tools.ts` (host) and `mcp/tools.ts` (Docker), with
  skill-name validation guard against path traversal.
- New table: `skill_preprocess_log` (v23).
- New env: `HELYX_SHELL_TIMEOUT_MS`, `HELYX_SHELL_OUTPUT_CAP`.
- Demo skill: `skills/git-state/SKILL.md`.
- 19 new unit tests covering stateless detection, duplicate-token
  expansion, name validation, fast-path log policy.

## v1.32.6

### chore: remove kesha-voice-kit, simplify TTS/ASR chains

Kesha-voice-kit removed entirely. Real-world latency on x64 CPU was
30–60s per request even after v1.5 (Vosk-TTS) — Yandex SpeechKit
(2-4s for paragraph-length input) covers Russian, Piper/Kokoro cover
English, Groq covers ASR. Kesha was redundant in practice and
held the docker image at +1 GB for baked TTS models.

**TTS chain after**:
- Russian (auto): Yandex → Piper → Groq
- English (auto): Piper → Kokoro → Groq

**ASR chain after**: Groq → local Whisper (HTTP fallback)

**Changes**:
- `utils/tts.ts`: removed `synthesizeKesha`, `synthesizeCurrentOnly`,
  kesha branches in auto-mode dispatch.
- `utils/transcribe.ts`: removed `transcribeKesha`,
  `ensureKeshaModels`, kesha fallback branch.
- `utils/benchmark.ts`: deleted (was kesha-vs-current comparison).
- `bot/media.ts`, `channel/tools.ts`: removed benchmark wiring.
- `config.ts`, `.env.example`: removed `KESHA_*` env vars.
- `Dockerfile`: removed kesha-engine binary download (24 MB) +
  `kesha install` model bake (~990 MB) + `espeak-ng` dep.
- `docker-compose.yml`: removed `KESHA_BIN` env.
- `README.md`: provider chains simplified, env-vars table trimmed.
- `docs/requirements/kesha-voice-kit-2026-04-19/`: PRD deleted
  (preserved in git history at commit `8ce06d5`).

**Migration**: nothing to do for users with `KESHA_TTS_ENABLED=false`
(default). Users who had it on: voice quality is unchanged — Yandex
serves Russian, Piper/Kokoro serve English, both already in chain.

**Image size**: docker image drops by ~1 GB (~990 MB models +
24 MB binary + ~30 MB espeak-ng).

**Reversible**: `git revert <sha>` restores everything; the kesha
PRD lives at `8ce06d5^:docs/requirements/kesha-voice-kit-2026-04-19/`.

## v1.32.4

### feat: kesha-voice-kit v1.5 compatibility (Vosk-TTS for Russian)

Kesha v1.5.0 (2026-04-29) replaced Piper-RU with Vosk-TTS — multi-speaker,
BERT prosody, dictionary G2P. Pre-v1.5 voice IDs (`ru-denis`, `ru-irina`)
no longer resolve. The Russian quality user complaint from v1.32.0 is
the explicit motivation for the upstream change.

**Changes**:
- `config.ts`: new `KESHA_VOICE_RU` (default `ru-vosk-m02`) and
  `KESHA_VOICE_EN` (default `en-af_heart`). Operators who need a
  different speaker can override via env without code change.
  Available RU voices: `ru-vosk-{m01,m02,f01,f02,f03}`. macOS users
  can also use `macos-com.apple.voice.compact.ru-RU.Milena` for the
  zero-install AVSpeech path.
- `utils/tts.ts:synthesizeKesha`: voice ID now read from config
  (was hardcoded `"ru-denis"` / `"en-af_heart"`).
- `utils/tts.ts` (auto-routing comment): updated to reflect that
  Kesha's Russian quality is now competitive with Piper-RU under
  Vosk-TTS. Order preserved (Yandex → Piper → Kesha → Groq) for
  observable-behavior continuity; can flip Piper / Kesha later if
  Vosk-TTS proves consistently better in practice.
- `.env.example`: documented the new envs + the pre-v1.5 ID
  deprecation. Comment also points at `kesha install --tts` (~990 MB
  download for new models) and the `~/.cache/kesha/models/{g2p,piper-ru}`
  cleanup that operators upgrading from v1.4.x can run to reclaim
  ~700 MB.

**Operational steps for upgrade** (operator-side, not code):
```bash
bun add -g @drakulavich/kesha-voice-kit@latest
kesha install --tts                          # ~990 MB
rm -rf ~/.cache/kesha/models/{g2p,piper-ru}  # reclaim ~700 MB
```

Existing installs that don't upgrade kesha-engine will keep working —
helyx defaults `KESHA_VOICE_RU=ru-vosk-m02` which the pre-v1.5 engine
will reject as "unknown voice", logging a warning. The fallback chain
(Yandex → Piper → Groq) still produces audio, just without Kesha's
contribution. Operators can also pin the old engine + override
`KESHA_VOICE_RU=ru-denis` to keep current behavior.

151/151 unit tests pass.

## v1.32.3

### fix: review follow-ups (1 blocker + 1 major + 5 minor)

Closes 7 findings from the v1.32.2 review pass.

**[F-001] BLOCKER — migration v22 referenced `admin_commands.updated_at`** which
is not part of the v1.32.0 schema (added only in archived agent-runtime
migrations). On the live install the column happens to exist, but a fresh
clone of v1.32.x would have failed to migrate with `column "updated_at"
does not exist`. Migration v22 rewritten as three explicit `tx`-tagged
SQL blocks (one per table); `admin_commands` no longer touches a
non-existent column. Eliminates the table-list loop entirely.

**[F-002] MAJOR — `tx.unsafe()` with interpolated identifiers**: replaced by
three hardcoded `tx\`...\`` calls. No more pattern of "interpolate a
table name into unsafe SQL" that future contributors might copy into
untrusted contexts.

**[F-003] MINOR — `validateMigrationRegistry` check ordering**: integer +
positive check now runs FIRST. Previous order (dedup → monotonicity →
integer) silently let fractional values pass earlier loops because the
`<=` comparison in monotonicity is permissive on non-integers.

**[F-004] MINOR — backup-db.sh pg_dump stderr swallowed**: added `2>&1`
before the pipe so warnings land in the cron log file, not just on the
controlling terminal.

**[F-005] MINOR — backup-db.sh gzip integrity not verified**: added
`gzip -t` after the size check. Catches the partial-write case (disk
full mid-stream produces > 1 KB but corrupt archive that the size
check alone would let pass).

**[F-006] MINOR — backup-db.sh rotation glob unquoted**: quoted the full
path `"${BACKUP_DIR}/${DB_NAME}"_*.sql.gz`. Defends against env-var
overrides containing spaces.

**[F-007] MINOR — migration-registry tests re-implemented the validator**:
exported `validateMigrationRegistry(input?)` with default-arg
preservation of the production call site. Synthetic-bad-input tests
now call the real function via the new param. Drift between test
expectations and implementation is no longer possible.

### Tests

`tests/unit/migration-registry.test.ts`: synthetic-bad-input cases
now invoke the real validator; added a 4th case proving the
integer-first ordering produces the cleaner error path. 151/151
unit tests pass.

### Live verification

Backup script smoke: 212 KB dump, gzip-integrity OK, rotation honored.

## v1.32.2

### chore(migrations): validate registry on startup — reject dupes / non-monotonic / non-positive-int

Migration framework's `pending = filter(version > current)` logic
silently breaks if two migrations share a version (only one gets
recorded in `schema_versions`; the other is forgotten) or if versions
don't ascend monotonically.

`validateMigrationRegistry()` runs at the top of `migrate()`:
- duplicate version → throw with `[db] duplicate migration version: vN`
- non-strictly-ascending order → throw with `[db] non-monotonic migration order at index i: vX follows vY`
- non-integer or `< 1` → throw

`tests/unit/migration-registry.test.ts` (4 cases) re-derives versions
from `memory/db.ts` source via regex and asserts the same invariants
plus 3 synthetic-bad-input cases.

150/150 unit tests pass. Verified live: planting a duplicate v5 makes
`bun memory/db.ts` throw the expected error.

## v1.32.1

### fix: postgres.js v3 jsonb cast bug — silent scalar-string storage

Eight call sites in v1.32.0 used the broken `${JSON.stringify(x)}::jsonb`
pattern. postgres.js v3 silently strips trailing `::jsonb` casts on
parameter placeholders → values bound as TEXT → JSONB columns received
the string-literal form (`'"{\"k\":\"v\"}"'`) rather than the parsed
object. `jsonb_typeof()` reports `'string'` instead of `'object'`.

**Real symptom in production**: `services/project-service.ts` idempotency
check `(payload->>'project_id')::int = ${id}` returned NULL on the
scalar-string rows, so the check never found duplicates and the same
`proj_start` admin command could be enqueued multiple times for one
project. App-side reads were defended by `normalizeCLIConfig()` and
admin-daemon's `typeof === "string" ? JSON.parse : raw` so the bug
hid behind the JS layer.

**Sites fixed** (`${JSON.stringify(x)}::jsonb` → `${sql.json(x)}`):
- `sessions/manager.ts` — register `metadata`, `cli_config`;
  `updateCliConfig`
- `bot/commands/tmux-actions.ts` — admin_commands payload
- `bot/commands/interrupt.ts` — admin_commands payload
- `bot/commands/monitor.ts` — admin_commands docker_restart payload
- `mcp/dashboard-api.ts` — admin_commands docker_restart payload
- `services/project-service.ts` — admin_commands proj_start/stop payload

**Migration v22**: idempotent parse-back for `sessions.metadata`,
`sessions.cli_config`, `admin_commands.payload`. Updates rows where
`jsonb_typeof = 'string'` AND text starts with `"{` or `"[` (size
bounded 4 B – 1 MB). Re-running finds zero rows.

**Live DB application** (this install had legacy data from before the
fix): 66 `admin_commands.payload` rows reverted from scalar-string to
proper JSONB object via direct SQL since the runtime DB schema_versions
already exceeded v22 from prior agent-runtime work that has since been
archived.

**Test** (`tests/unit/jsonb-cast-v1.32.test.ts`, 3 cases):
- session register persists `metadata` + `cli_config` as JSONB objects
- `admin_commands.payload` lands as object with extractable `->>'key'`
- the project-service idempotency `(payload->>'project_id')::int = N`
  predicate matches a row inserted with the new code path

146/146 unit tests pass.

## v1.31.0

### fix: security hardening + concurrency correctness (full project review)

Comprehensive review of 58 files (4009 insertions since v1.24.0) produced 6 blockers
and 18 major findings — all fixed in this release.

**Security:**
- `handleMonitorCallback` now checks `TELEGRAM_CHAT_ID` before queuing Docker/daemon
  restarts — matches the guard already present in `handleSupervisorCallback`
- `scan_project_knowledge` MCP tool validates the target path is within
  `HOST_PROJECTS_DIR` / `HOME` to prevent path traversal
- `cli.ts` `helyx add` / `helyx remove`: allowlist regex validation + LIKE wildcard
  escaping (`%`, `_`, `\`) — `helyx remove %` no longer deletes all projects
- Dashboard restart buttons now require `window.confirm()` before firing
- Dashboard mutation errors (restart daemon / restart container) now surface to the
  user instead of being silently swallowed

**Concurrency:**
- All 5 supervisor `setInterval` loops now carry in-flight guards
  (`sessionCheckRunning`, `queueCheckRunning`, `voiceCheckRunning`,
  `broadcastRunning`, `idleCheckRunning`) — prevents overlapping executions that
  caused duplicate `proj_start` commands and duplicate Telegram alerts
- `tgPost` 429-retry now creates a fresh `AbortSignal.timeout(10_000)` instead of
  reusing the already-elapsed one from the first request — all retries actually fire
- `writeProcessHealth`: in-flight guard + `timeout 10 docker ps` to prevent DB pool
  starvation when Docker daemon is hung
- `admin-daemon` startup: reset `admin_commands` rows stuck at `status='processing'`
  (crash-recovery for commands lost between TX commit and `setImmediate` dispatch)

**Data integrity:**
- `checkIdleSessions`: `forceSummarize` return value checked before deleting messages
  — no more data loss when summary quality check skips trivial content
- `checkIdleSessions`: `deleteBefore` timestamp captured before `forceSummarize` call
  — messages arriving during the 30s Ollama call are not deleted
- `IDLE_COMPACT_MIN`: minimum bound `Math.max(10, ...)` prevents accidental compaction
  of all sessions when env var is empty or zero
- `voiceStatusId` race fixed: `INSERT INTO voice_status_messages` is now `await`-ed
  before `enqueueForTopic` — `clearVoiceStatus()` always has a valid ID; removed
  redundant explicit calls on early-return paths (only `finally` runs cleanup now)

**Correctness:**
- `updateDiff` recursive self-call on Telegram edit failure replaced with direct
  non-recursive `sendTelegramMessage` — eliminates stack overflow risk
- `diffMessages` key now includes `message_thread_id` via `diffKey(chatId, extra)` —
  prevents key collision across multiple forum topics sharing the same `chatId`
- `handleMonitor` refresh: `handleMonitor(ctx)` called before `deleteMessage()` so
  the old message stays intact if the new send fails
- `gemma4:e4b` hardcode replaced with
  `OLLAMA_CHAT_MODEL ?? SUMMARIZE_MODEL ?? "gemma4:e4b"` in both `supervisor.ts`
  and `supervisor-actions.ts` — no more 10s hang on installs without that model
- `sendStatusBroadcast` success log: `console.error` → `console.log`

---

## v1.30.0

### feat: Supervisor idle auto-compact + SUMMARIZE_MODEL + summary quality validation

- **feat(supervisor)**: idle session auto-compact after `IDLE_COMPACT_MIN` minutes
  (default 60) with ≥10 messages — calls `forceSummarize`, clears cache + DB
- **feat(memory)**: `SUMMARIZE_MODEL` env var — use local Ollama model for
  summarization (`SUMMARIZE_MODEL=gemma4:e4b`), falls back to main LLM on failure
- **feat(memory)**: summary quality validation before saving — rejects trivial
  summaries (`< 50 chars`, matches "nothing significant" patterns); pre-check skips
  summarization for sessions with avg message length < 25 chars
- **feat(setup)**: Ollama detection in setup wizard — prompts to configure
  `EMBEDDING_MODEL` and `SUMMARIZE_MODEL` when Ollama is available

---

## v1.29.0

### feat: Supervisor LLM diagnosis with Ollama + /status in supervisor topic

- **feat(supervisor)**: switched to `gemma4:e4b` via Ollama `/api/chat` with
  `think: false` (~3.2s vs 7.6s for thinking models)
- **feat(supervisor)**: any message in supervisor topic returns live status + LLM
  assessment of system health, scoped to Helyx monitoring context
- **feat(supervisor)**: recovery verification — polls `active_status_messages` for
  60s after `proj_start`; sends ✅ or ⛔ result; inline 🔄 retry button on failure
- **feat(supervisor)**: 5-minute status broadcast replaces hourly pulse — deletes
  previous message so new one triggers notification

---

## v1.28.0

### feat: Helyx Supervisor — automated session health monitoring

New `scripts/supervisor.ts` module integrated into `admin-daemon`:

- **Session watchdog**: checks `active_status_messages` every 60s — stale heartbeat
  (> 2 min) triggers `proj_start` via `admin_commands`
- **Queue watchdog**: stuck `message_queue` entries (> 5 min, `delivered=false`)
  surface as inline-button alerts (🔄 Restart / ✅ Ignore)
- **Voice cleanup**: `voice_status_messages` rows > 3 min edited to "bot restarted"
  warning + deleted from DB
- **LLM diagnosis**: every incident includes an Ollama explanation (best-effort,
  10s timeout, skipped gracefully when Ollama unavailable)
- **Telegram notifications**: all alerts → `SUPERVISOR_TOPIC_ID` with 429 retry
- **Idempotency**: 5-minute dedup window prevents duplicate alerts per incident

---

## v1.27.7

### fix(voice): track status messages in DB — recover stale "downloading..." on restart

When the bot restarted mid-download, the "🎤 Voice message — downloading..." Telegram
message was never updated, leaving it visually stuck forever. Fix:
- New `voice_status_messages` table: each in-flight voice download registers its
  Telegram status message ID.
- On bot startup, `recoverStaleVoiceStatusMessages` edits any rows older than 5 min to
  "⚠️ Bot restarted — voice message was not processed. Please resend."
- DB row is deleted via `finally {}` after the queue task completes (success or error).

### fix(voice): explicit file_path null check + error reason in status message

Telegram Bot API omits `file_path` for files >20 MB. Using `file.file_path!` (non-null
assertion) caused a silent TypeError crash. Fix throws a descriptive error
(`"File not accessible via Bot API, possibly >20 MB"`). Download failures now show the
actual reason in the Telegram status message instead of a generic "Failed to download".

### fix(voice): 30 s download timeout + queued/downloading status distinction

`downloadFile` had no timeout on the Telegram CDN fetch — a slow response blocked the
per-topic queue indefinitely. Added `AbortSignal.timeout(30_000)`. Status message now
shows "queued..." when the slot is occupied and updates to "downloading..." when the
task actually starts.

---

## v1.27.6

### fix(tmux-watchdog): auto-confirm dev-channel prompt in ALL windows, not just active sessions

Root cause of the "stuck at Enter to confirm" deadlock: `pollWindows()` only
checked windows with active sessions, but a session can only become active *after*
the startup prompt is confirmed — a circular dependency. Fix adds a global window
scan at the top of each poll cycle that sends Enter to any window showing the
`--dangerously-load-development-channels` warning, regardless of session state.

### fix(channel): heartbeat failure counter — exit after 2 consecutive DB errors

Previous code used `.catch(() => true)` on `renewLease()`, silently treating any
DB error as "lease still held". This meant a channel.ts process whose DB connection
died would keep running indefinitely, holding a zombie session. Fix tracks
consecutive failures; exits after 2 so the session is released and a fresh restart
can recover.

### fix(tts): return audio format from synthesize() — prevent MP3-as-WAV delivery

`synthesize()` previously returned `Buffer | null`; callers always sent
`audio/wav` / `voice.wav`. Yandex and OpenAI return MP3, so Telegram rejected the
audio. Fix changes the return type to `{ buf: Buffer; fmt: "mp3" | "wav" } | null`.
Each provider now tags its output format; `maybeAttachVoice` and `maybeAttachVoiceRaw`
use the correct MIME type and filename (`voice.mp3` vs `voice.wav`).

### fix(message_queue): deduplicate on restart — prevent double delivery after Docker restart

Root cause of duplicate responses after `docker compose up -d`: grammY's long-polling
re-delivers Telegram updates that weren't acknowledged before the process died. The
same message was inserted into `message_queue` twice (no uniqueness constraint), both
rows were dequeued and delivered to Claude, producing two replies.

Fix:
- Migration v19: partial unique index on `message_queue(chat_id, message_id)` excluding
  empty strings and `'tool'` entries.
- `bot/text-handler.ts` and `bot/media.ts`: INSERTs now use
  `ON CONFLICT ... DO NOTHING` so duplicate Telegram updates are silently dropped.

---

## v1.27.5

### fix(status): spinner animates at 1 fps instead of every 5 s

Status message edit interval reduced from 5 000 ms to 1 000 ms so the braille
spinner visibly rotates every second. The edit is cheap — pane snapshot and token
counters are already cached; only the spinner frame and elapsed counter change on
each tick.

---

## v1.27.4

### feat(bot): `/interrupt` command — interrupt running Claude session via Telegram

New `/interrupt` Telegram command (`bot/commands/interrupt.ts`):

- If one active remote session → interrupts immediately, no extra prompts.
- If multiple active sessions → shows inline keyboard with ⚡ button per session.
- Inserts `tmux_send_keys` + `esc` action into `admin_commands` queue.

### fix(admin-daemon): poll-based interrupt confirmation instead of fixed sleep

`tmux_send_keys` with `action: "esc"` now polls for the confirmation dialog
(`Enter to confirm / Esc to cancel`) in a loop (200 ms intervals, 1.5 s deadline)
instead of a fixed 800 ms sleep. Faster on quick machines, reliable on slow ones.
Result message distinguishes confirmed vs. Escape-only.

### feat(status): animated braille spinner with stale indicator

`channel/status.ts` now uses a 10-frame braille spinner (⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏) instead
of a static ⏳ icon. If no `update_status` call arrives for >60 s, the spinner
shows ⚠️ to indicate the session may be stalled.

### fix(channel/tools): delete status after reply is sent

`reply` tool previously deleted the status message before sending the reply, so
the ✅ completion indicator briefly disappeared before the answer appeared.
Status is now deleted after the reply is confirmed sent.

### fix(run-cli.sh): faster and longer auto-confirm polling

Shell-side "development channels" warning auto-confirmer now polls every 0.5 s
(was 1 s) for up to 120 iterations (60 s, was 30 s). Comment updated to reflect
the actual behaviour.

### fix(tmux-watchdog): fallback dev-channel prompt auto-confirm

Added `detectDevChannelPrompt()` as a watchdog fallback for the startup
`--dangerously-load-development-channels` warning. If `run-cli.sh`'s shell-side
watcher races or times out, the watchdog silently sends Enter on the next poll
cycle. No Telegram notification is generated.

### fix(tmux-monitor): visible-only pane capture; normalize status for comparison

`captureTmux()` now captures only the current visible screen (no `-S` scrollback
lines), eliminating ghost detections from already-answered dialogs and stale tool
calls. `normalizeForComparison()` strips elapsed time and token counters before
diffing, preventing status updates from firing every 5 s just because the timer
incremented.

---

## v1.27.3

### fix(projects): idempotency — suppress duplicate start/stop commands

Double-clicking a project button or rapid retries no longer enqueues duplicate
commands. Both layers are guarded:

- **UI layer** (`bot/commands/projects.ts`): checks `getPendingActions()` before
  enqueuing; answers the callback with "Already starting/stopping…" if one is
  already in flight. Also suppresses the Telegram "message is not modified" error
  (content unchanged → no-op instead of delete-and-resend).
- **Service layer** (`services/project-service.ts`): `ProjectService.action()`
  now skips `INSERT` if a matching `pending`/`processing` row already exists.
  `listAll()` uses a `LATERAL` join to surface the most relevant session
  (active preferred, then most-recently-active).

### fix(admin-daemon): kill ALL matching tmux windows to prevent zombie accumulation

`tmux kill-window -t "bots:<name>"` only kills the first matching window — if
multiple windows share the same name (e.g. after a rapid restart), the extras
survive as zombies. Fixed by looping `kill-window` until none remain:

```bash
while tmux kill-window -t "bots:<name>" 2>/dev/null; do :; done
```

Applied to both the `start` path (before re-creating the window) and the `stop`
path. Stop command now prefers `project_id` over name for the session status update.

### fix(tmux-watchdog): visible-only pane capture for permission prompt detection

Permission prompt detection previously used `capturePane()` which includes
scroll-back history. If a dialog had already been answered and scrolled out of
view, the watchdog would re-detect it as active — causing spurious "still active"
false positives.

**Fix:** added `capturePaneVisible()` (no `-S`/`-E` range → current screen only)
and switched permission detection and polling to use it. Dialogs in scroll-back
are already answered and must not trigger re-detection.

Also added a 1 s delay before the first polling iteration so a very fast
auto-approval doesn't make the dialog disappear before the first check, which
previously caused an immediate false "Resolved in terminal" on the first tick.

### fix(tts): language guard after LLM normalization

`normalizeForSpeech` now receives `isRussian` and injects a `Language: Russian /
English. DO NOT translate. Output in <lang> only.` prefix into the user message,
reducing wrong-language normalization.

Additionally, a post-normalization guard checks whether the script ratio changed
(Cyrillic vs Latin). If the normalizer returned text in the wrong language despite
instructions, the bot falls back to the pre-normalization stripped text so the TTS
model always receives input in the correct language.

### feat(docker): Piper TTS directory mounted into container

`docker-compose.yml` now mounts `./piper` as a read-only volume at `/app/piper`
and passes `PIPER_DIR=/app/piper`. The `piper/` directory is added to `.gitignore`
(binary + voice models are not tracked in git).

---

## v1.27.2

### feat(setup): TTS configuration in setup wizard with Piper voice selection

Setup wizard now includes a full TTS configuration block:

- **Provider selection**: auto / Piper / Yandex SpeechKit / Kokoro / OpenAI / Groq / Disable
- **Piper voice multi-select**: choose languages to download (English required); voices downloaded automatically from HuggingFace
  - English: `en_US-lessac-medium` (male)
  - Russian: `ru_RU-irina-medium` (female), `ru_RU-denis-medium` (male)
  - German, Spanish, French available
- **Piper language-aware model selection**: `PIPER_MODEL_EN` / `PIPER_MODEL_RU` env vars; Piper now picks the right model per detected language
- **Yandex SpeechKit**: API key, Folder ID, voice (alena/filipp/jane/omazh/zahar), language
- **Kokoro**: dtype and voice selection
- **OpenAI**: API key

Also:
- `config.ts`: `TTS_PROVIDER` enum extended with `"piper"`, `"openai"`, `"groq"`, `"none"`
- `utils/tts.ts`: language-aware Piper model selection; English auto-mode now tries Piper first before Kokoro

Setup wizard (`bun cli.ts setup`) now includes a full TTS configuration block:

- **Provider selection**: auto / Piper / Yandex SpeechKit / Kokoro / OpenAI / Groq / Disable
- **Piper**: configure custom `PIPER_DIR` and voice model filename
- **Yandex SpeechKit**: API key, Folder ID, voice (alena/filipp/jane/omazh/zahar), language
- **Kokoro**: dtype (q4/q8/fp16/fp32) and voice selection
- **OpenAI**: API key

All settings are written to `.env` automatically.

Also:
- `config.ts`: `TTS_PROVIDER` enum extended with `"piper"`, `"openai"`, `"groq"`, `"none"`
- `utils/tts.ts`: `PIPER_MODEL` now configurable via `PIPER_MODEL` env var; added `none`/`openai`/`groq` provider handling

---

## v1.27.1

### fix(channel): prevent duplicate replies on Stop/Start restart

When a Claude Code process was killed between a successful Telegram send and the
`UPDATE pending_replies SET delivered_at = NOW()` call, the `deliverPendingReplies`
recovery on next startup would resend the already-delivered message — causing
duplicate replies.

**Fix:** `delivered_at` is now set *before* the Telegram send, not after. This
gives at-most-once delivery semantics: if the process dies mid-send, recovery
won't retry (the message may be lost), but it won't send duplicates.

### fix(status): less alarmist response guard message

The 5-minute "no reply" guard message was reworded to be less alarmist — Claude
might simply be running extended thinking, not crashed.

---

## v1.27.0

### Live pane snapshots for all sessions in split-pane mode

Tmux watchdog now captures terminal output for every active session, including
projects running as panes inside a shared tmux window (i.e. `helyx up -s`).

Previously only sessions that had their own dedicated tmux window received
`pane_snapshot` updates — in split-pane mode all projects share window 0
("helyx"), so the watchdog couldn't find them by window name.

**Fix:** watchdog now falls back to matching sessions by `project_path` against
`pane_current_path` from `tmux list-panes -a`. If no window matches by name,
the matching pane (e.g. `0.3`) is used as the tmux target for both pane capture
and permission-prompt interactions.

Also in this release:
- **fix(permissions):** expire all pending permission requests on bot startup
  (previously only requests older than 2 min were expired, leaving orphaned
  pending rows when the bot restarted quickly)
- **fix(callbacks):** `.catch(() => {})` on `answerCallbackQuery` /
  `editMessageText` to silence "query is too old" errors after restart

---

## v1.26.0

### DB as single source of truth for projects

`tmux-projects.json` is removed. The `projects` DB table is now the only registry.

- `helyx add` — writes to `projects` table via `psql` (same as `/project_add` in bot)
- `helyx up` / `helyx ps` / `helyx remove` — all read from DB
- `/project_add` in bot — unchanged, already wrote to DB
- Adding a project via bot now automatically shows up in `helyx up` without any manual JSON editing

This eliminates the dual-registry problem where projects added via `/project_add` (bot) were invisible to `helyx up` (CLI).

---

## v1.25.0

### Process Monitor — Dashboard & WebApp

Process health dashboard now available in both the web dashboard and the Telegram WebApp.

#### Web dashboard (`/monitor` page)

New sidebar page (Monitor → `Activity` icon) with three sections:
- **admin-daemon** — PID, uptime, stale heartbeat warning (>90 s), `🔄 Restart daemon` button
- **Docker containers** — per-container status from `docker ps`, `🔄 Restart bot` button for the bot container
- **tmux sessions** — active session count from DB

Auto-refreshes every 15 s; restart buttons optimistically queue `admin_commands` and re-poll after a brief delay.

#### Telegram WebApp (`🖥 Procs` tab)

New fifth tab in the WebApp bottom nav, styled with Telegram CSS variables. Shows the same three sections (admin-daemon, Docker, tmux sessions) with restart buttons. Available even when no session is selected (host-level view).

#### API

- `GET /api/process-health` — returns `process_health` rows + active session count
- `POST /api/process-health/restart-daemon` — queues `restart_admin_daemon` admin command
- `POST /api/process-health/restart-docker` — queues `docker_restart {container}` admin command

#### Files

- `dashboard/src/pages/Monitor.tsx` — new dashboard page
- `dashboard/webapp/src/components/ProcessHealth.tsx` — new WebApp component
- `mcp/dashboard-api.ts` — `handleGetProcessHealth`, `handleProcessAction` handlers
- `dashboard/src/api/client.ts` — `ProcessHealthRow`, `ProcessHealthResponse` types + API methods
- `dashboard/webapp/src/api.ts` — `processHealth`, `restartDaemon`, `restartDockerContainer` methods
- `dashboard/src/i18n.ts` — `nav.monitor` translations (EN/RU)

---

## v1.24.0

### tmux Watchdog — Session Health Monitoring & External MCP Permissions

Host-side watchdog that polls active Claude Code sessions every 5 s and routes problems to Telegram with actionable buttons.

#### Permission routing for external MCP tools

Claude Code's built-in `permission_request` channel only covers native tools (Bash, Edit, Read). External MCP tools (docker, github, etc.) show an interactive dialog in the terminal. The watchdog intercepts these and routes them to Telegram with the same **✅ Yes / ✅ Always / ❌ No** buttons. User response is fed back via `tmux send-keys`. The **Always** action writes the tool to `settings.local.json` for permanent auto-approval.

#### Stall detection

Detects when a session shows a spinner but `last_active` hasn't been updated for 2.5+ min — the definitive signal of a hung MCP transport. Alert includes **[⚡ Interrupt]** button that sends `Escape` + auto-confirms the interrupt prompt. Cooldown: 10 min.

#### Editor detection

Detects vim/nano opened in the pane (e.g. from `git commit` without `-m`). Alert includes **[📝 Force close]** button that sends `:q!` `Enter`. Cooldown: 5 min, resets when editor closes.

#### Credential prompt detection

Detects `Password:`, passphrase, or git https Username prompts blocking the session. Informational alert. Cooldown: 5 min.

#### Crash / restart detection

Detects `[run-cli] Exited with code N` from the auto-restart wrapper. Informational alert; `run-cli.sh` restarts automatically. Cooldown: 3 min.

#### Architecture

- `scripts/tmux-watchdog.ts` — replaces `tmux-permission-watcher.ts`; all detectors in one file
- `scripts/admin-daemon.ts` — starts the watchdog; adds `tmux_send_keys` command handler
- `bot/commands/tmux-actions.ts` — new `tmux:ACTION:PROJECT` callback handler
- `bot/callbacks.ts` — registers `tmux:` prefix
- `memory/db.ts` — migration v16: `tmux_target TEXT` column on `permission_requests`
- `docs/tmux-watchdog.md` — architecture and detector reference
- `tests/unit/tmux-watchdog.test.ts` — 64 unit tests for all pure detection functions

Only windows with `status = 'active'` DB sessions are polled; idle projects are skipped entirely.

#### Telegram timeout fix (v1.23.x backport)

- `channel/telegram.ts` — `FETCH_TIMEOUT_MS = 10 s` + `MAX_TOTAL_MS = 60 s` total deadline on all Telegram API calls; prevents infinite hang on network stall (root cause of 37-min session freezes)
- `channel/permissions.ts` — fast-fail auto-deny when `sendTelegramMessage` fails instead of silently polling for 10 min

---

## v1.23.0

### Admin Daemon Auto-Start

- **`helyx up` now starts admin-daemon** — `ensureAdminDaemon()` is called after tmux windows are launched; checks `pgrep` and spawns `admin-daemon.ts` in background if not running. Applies to both fresh start and "already running" branches.
- **`helyx setup` installs systemd service** — copies `scripts/helyx.service` to `/etc/systemd/system/helyx@USER.service` and enables it so `helyx up` + admin-daemon auto-start on boot. Gracefully skips with manual instructions if sudo is unavailable.
- **`/projects` ▶️ Start button now works out of the box** — previously required admin-daemon to be started manually; now guaranteed to be running after any `helyx up`.

## v1.22.0

### UX Improvements

- **Voice to disconnected topic** — early exit before Whisper transcription; user sees a clear error with `/standalone` hint instead of a silent failure
- **Better "session not active" message** — shows project path, explains auto-reconnect, links to `/standalone` and `/sessions`
- **Typing indicator refresh** — typing action re-sent every 4s during long responses; correctly targets forum topic via `message_thread_id`
- **Queue depth feedback** — "⏳ In queue (#N)..." message when a request is waiting behind another in the per-topic queue
- **`/quickstart` command** — 5-step onboarding guide: forum group → project add → Claude Code launch
- **Session crash notifications** — forum topic receives a message when a session terminates unexpectedly
- **`escapeHtml()` utility** — shared in `bot/format.ts`; all user-supplied strings in HTML messages are now properly escaped
- **N+1 SQL eliminated** in `sessions/manager.ts` — `project_path` merged into existing SELECTs in `disconnect()` and `markStale()`

## v1.21.0

### Interactive Polls

Claude can ask clarifying questions as native Telegram polls (`send_poll` MCP tool). You tap answers, press **Submit ✅**, and results flow back automatically as a user message. Supports forum topic routing, 24h expiry, and vote retraction. See [Interactive Polls guide](guides/polls.md).

### Read Receipts

👀 reaction when the bot receives your message, ⚡ when Claude Code picks it up and starts working.

### Codex Code Review

OpenAI Codex CLI integration for AI-powered code review. Authenticate headlessly via `/codex_setup` (device flow, no terminal needed). Trigger via `/codex_review` or natural language. Falls back silently to Claude's native review on quota or auth errors. See [Codex Review guide](guides/codex.md).

### `/forum_clean` command

Scans all projects with a `forum_topic_id`, validates each against the Telegram API, and nulls out IDs that correspond to deleted topics. Run `/forum_sync` afterward to recreate missing topics.

## v1.20.0

### Forum Topics — One Topic Per Project

The primary UX model is now a **Telegram Forum Supergroup** where each project has a dedicated topic:

- `/forum_setup` — run once in the General topic; bot creates one topic per registered project and stores the group ID in `bot_config`
- `/project_add` — automatically creates a forum topic for the new project when forum is configured
- **Message routing** — `sessions/router.ts` resolves `message_thread_id` → project → active session; General topic (thread ID = 1) is control-only
- **Status messages** — `StatusManager` in `channel/status.ts` sends all status updates to the project topic; project name prefix suppressed (the topic already identifies the project)
- **Permission requests** — `PermissionHandler` in `channel/permissions.ts` sends Allow/Always/Deny buttons to the correct project topic
- **`reply` and `update_status` MCP tools** — automatically include `message_thread_id` when called from a forum session
- **Forum cache** — `bot/forum-cache.ts` lazy-loads `forum_chat_id` from DB with invalidation on setup/sync
- **DB migration v13** — `forum_topic_id INTEGER` column on `projects`, `bot_config` table for runtime settings
- **34 new unit tests** — `tests/unit/forum-topics.test.ts` covers routing logic, icon color rotation, `replyInThread`, StatusManager forum target, PermissionHandler forum target, migration schema shape
- **Backward compatible** — if `/forum_setup` was never run, the bot operates in DM mode unchanged

## v1.19.0

### Lease-Based Session Ownership
Replaced `pg_advisory_lock` with a `lease_owner` + `lease_expires_at` column in the `sessions` table (migration v12). The lease is renewed every 60 seconds; if the channel process crashes, the lease auto-expires after 3 minutes and another process can take over. Eliminates orphaned locks and connection-scope issues from PostgreSQL pool reconnects.

### Session State Machine
`sessions/state-machine.ts` defines valid status transitions and enforces them atomically. Invalid transitions (e.g., `terminated → active`) are blocked with a warning log. All disconnects in `sessions/manager.ts` and `channel/session.ts` now route through `transitionSession()`.

### File Intent Prompt

Files and photos received without a caption now trigger a prompt: `📎 filename saved. What should I do with it?`. The bot waits up to 5 minutes for the user's reply, then forwards the file to Claude with that text as the caption. Files with a caption still forward immediately.

### MessageService & SummarizationService
`services/message-service.ts` and `services/summarization-service.ts` wrap short-term memory and summarizer functions with a clean typed API, including `queue()` with attachments support and `pendingCount()`.

### Centralized Telegram API Client
`channel/telegram.ts` now exposes a unified `telegramRequest()` with automatic retry on 429 (respects `retry_after`) and 5xx errors (3 retries with backoff). All tool calls and status updates route through it.

### Cleanup Jobs with Dry-Run
`cleanup/jobs.ts` exposes `runAllCleanupJobs(dryRun)` with per-job row counts. `handleCleanup` in the bot and `helyx cleanup --dry-run` in the CLI use it to preview or apply cleanup.

### Security Fail-Fast
Bot exits immediately at startup if `ALLOWED_USERS` is empty and `ALLOW_ALL_USERS=true` is not set. No silent open-access deployments.

### Anthropic CLI Usage Tracking

Claude Code (Anthropic) model usage is now visible in the dashboard Stats page and the Telegram Mini App session monitor. When a CLI session response completes, the token count captured from the tmux/output monitor is recorded in `api_request_stats` with `provider=anthropic` and model from the session's `cli_config`. The "By model" table in both UIs now shows Sonnet/Opus/Haiku usage alongside standalone providers (Google AI, OpenRouter, Ollama).

### Media Forwarding

Photos, documents, and videos forwarded to Claude via MCP channel with structured `attachments` field (`base64` for images ≤5 MB, `path` for larger files). Migration v11 adds `attachments JSONB` to `message_queue`.

## v1.18.0

### Service Layer

`services/` directory introduces typed, testable wrappers over raw SQL for all domain operations. `ProjectService.create()` atomically handles INSERT + remote session registration. `PermissionService.transition()` enforces the state machine — `pending → approved | rejected | expired` — and rejects re-transitions into terminal states.

### Structured Logging (Pino)

All `console.log/error/warn` replaced with Pino structured logging. `logger.ts` exports two loggers: `logger` (stdout) and `channelLogger` (stderr fd 2, safe for MCP stdio). Every log entry carries structured fields (`sessionId`, `chatId`, `messageCount`) — searchable with any JSON log aggregator. Set `LOG_LEVEL=debug` in `.env` for verbose output.

### Channel Adapter — 7 Modules

The `channel.ts` monolith is now `channel/` with focused modules: `session.ts`, `permissions.ts`, `tools.ts`, `status.ts`, `poller.ts`, `telegram.ts`, `index.ts`. Each module owns one concern; the entrypoint wires them together.

### Environment Validation (Zod)

`config.ts` validates all env vars with Zod at startup. Missing required variables produce a clear error and immediate exit instead of a runtime crash on first use. `ALLOWED_USERS` is now required — `ALLOW_ALL_USERS=true` must be set explicitly for open access.

### Unit Test Suite

43 pure unit tests with no DB, no network, no Telegram: `tests/unit/session-lifecycle.test.ts`, `tests/unit/permission-flow.test.ts`, `tests/unit/memory-reconciliation.test.ts`. Run with `bun test tests/unit/` — completes in ~24ms.

## v1.17.0

See [ROADMAP](docs/ROADMAP.md) for earlier version history.

## v1.14.0

### Google AI Provider in Setup Wizard

Re-added Google AI (Gemma 4) as an interactive option in `helyx setup`. The wizard now presents all four supported providers: Anthropic / Google AI / OpenRouter / Ollama. Selecting Google AI prompts for `GOOGLE_AI_API_KEY` and `GOOGLE_AI_MODEL` (default: `gemma-4-31b-it`).

### MCP Tools: react and edit_message in Channel Adapter

Added `react` (set emoji reaction) and `edit_message` (edit a bot message) to the `channel.ts` stdio MCP adapter. Both tools were already available in the HTTP MCP server — now they work in all connection modes.

## v1.13.0

### Telegram Mini App — Claude Dev Hub

A mobile-first WebApp accessible via the **Dev Hub** button in Telegram. Features:
- **Git browser** — file tree, commit log, status, diff viewer
- **Permission manager** — Allow / Deny / Always Allow from mobile
- **Session monitor** — live session status (working/idle/inactive), API stats by model (including Anthropic Claude usage from CLI sessions), token totals with cost estimate, permission history with tool breakdown, recent tool calls

See [Mini App Guide](guides/webapp.md) for full feature description and auth details. Full technical spec: [`dashboard/webapp/SPEC.md`](dashboard/webapp/SPEC.md)

## v1.12.0

### Local Session Management

- **Delete local sessions from Telegram** — `/sessions` now shows `🗑 Delete` inline buttons for local sessions that are not active; clicking deletes all session data and refreshes the list
- **Delete local sessions from dashboard** — Sessions table gains a `Delete` action column; button is visible only for `source=local` + non-active rows; uses `useMutation` with query invalidation
- **`source` field in sessions API** — `GET /api/sessions` and `GET /api/overview` now return `source` (`remote` | `local` | `standalone`); added to `Session` TypeScript interface

### Session Source Refactoring

Three distinct modes now instead of two:

| `CHANNEL_SOURCE` env | Mode | DB behavior |
|---|---|---|
| `remote` | `helyx up` / tmux | One persistent session per project; reattaches on reconnect |
| `local` | `helyx start` | New temporary session each run; work summary on exit |
| _(not set)_ | Plain `claude` | No DB registration (`sessionId = null`), no polling |

Previously, unset `CHANNEL_SOURCE` defaulted to `local`. Now it is a distinct standalone mode that skips DB entirely — preventing phantom sessions when running `claude` without the bot.

### CLI Changes

- **`helyx start`** — no longer invokes `run-cli.sh`; spawns `claude` directly with `CHANNEL_SOURCE=local` (simpler path, no auto-restart loop for local sessions)
- **`helyx restart`** — after rebuild, syncs `TELEGRAM_BOT_TOKEN` from `.env` into `~/.claude.json` MCP server config (`syncChannelToken`), so channel auth stays in sync without manual edits
- **`run()` helper** — new `stream: true` option pipes stdout/stderr directly to terminal (used in restart for real-time build output)

## v1.11.0

### Dashboard Project Management
- **Projects page** — create, start, and stop projects directly from the web dashboard (previously Telegram-only)
- **SSE notifications** — `GET /api/events` streams `session-state` events to dashboard via Server-Sent Events
- **Browser notifications** — dashboard requests Notification permission and shows push notifications on session state changes
- **Projects API** — `GET/POST /api/projects`, `POST /api/projects/:id/start|stop`, `DELETE /api/projects/:id`

### Memory TTL per Type
- **Per-type retention** — each memory type has its own TTL: `fact` 90d, `summary` 60d, `decision` 180d, `note` 30d, `project_context` 180d
- **Hourly cleanup** — expired memories deleted automatically based on `created_at`
- **Configurable** — override via `MEMORY_TTL_FACT_DAYS`, `MEMORY_TTL_SUMMARY_DAYS`, etc.
- **DB migration v9** — `archived_at` column + partial index on `memories` table

## v1.10.0

### Smart Memory Reconciliation
- **LLM deduplication** — `/remember` and work summaries no longer blindly insert; similar memories are found via vector search, then `claude-haiku` decides ADD / UPDATE / DELETE / NOOP
- **Updated replies** — `/remember` now shows `Saved (#N)` / `Updated #N` / `Already known (#N)` based on what actually happened
- **project_context deduplication** — session exit summaries update existing project context instead of accumulating duplicates
- **Graceful fallback** — Ollama or Claude API unavailable → falls back to plain insert, no data loss
- **New config** — `MEMORY_SIMILARITY_THRESHOLD` (default `0.35`) and `MEMORY_RECONCILE_TOP_K` (default `5`)

## v1.9.0

### Session Management Redesign
- **Persistent Projects** — `projects` DB table, `/project_add` saves to DB (not JSON file)
- **Remote/Local Sessions** — one remote session per project (persistent), multiple local (temporary per process)
- **Work Summary on Exit** — local session exit triggers AI summary of work done ([DECISIONS][FILES][PROBLEMS][PENDING][CONTEXT]), vectorized to long-term memory
- **Session Switch Briefing** — switching sessions shows last project context summary, injected as system context
- **Semantic Search** — `search_project_context` MCP tool + `search_context` command
- **Archival TTL** — messages and permission_requests archived on summarize, deleted after `ARCHIVE_TTL_DAYS` (default 30)
- **Status vocab** — `active | inactive | terminated` (was `active | disconnected`)
- **DB migrations v6-v8** — projects table, archived_at columns, project_id FK, unique remote-per-project

## v1.8.0

### Skills & Commands Integration
- **`/skills`** — Interactive skill browser with inline buttons (reads from `~/.claude/skills/`)
- **`/commands`** — Custom command launcher (reads from `~/.claude/commands/`)
- **`/hooks`** — View configured Hookify rules
- **Deferred input** — Tools requiring args prompt user then enqueue
- **Icon support** — 38+ emojis for quick visual identification

### Session Management Commands
- **`/add`** — Register project as Claude Code session (prompts for path, auto-switches)
- **`/model`** — Select Claude model via inline buttons (stored in `cli_config.model`)
- **Adapter pattern** — `adapters/ClaudeAdapter` (message_queue), extensible registry
- **Session router** — `sessions/router.ts` typed routing: standalone / cli / disconnected

### CLI Refactoring
- **`start [dir]`** — Register + launch project in current terminal (replaces old start = docker-only)
- **`docker-start`** — New command for `docker compose up -d` (old `start` behavior)
- **`add [dir]`** — Now registration-only (saves to config + bot DB, no launch)
- **`run [dir]`** — New command to launch registered project in terminal
- **`attach [dir]`** — New command to add window to running tmux `bots` session
- **tmux session renamed** — `claude` → `bots` (hosts both claude and opencode windows)

### Database Improvements
- **JSONB normalization** — Safe PostgreSQL storage with explicit casting
- **Read-merge-write** — Concurrent-safe provider config updates
