#!/bin/bash
# Auto-restart wrapper for Claude Code CLI sessions.
# Usage: scripts/run-cli.sh /path/to/project
#
# Runs claude with channel adapter in a loop, restarting on crash.
# Clean exit (code 0) stops the loop.
#
# When running outside tmux, captures terminal output via `script`
# to /tmp/claude-output-<project>.log for progress monitoring.

PROJECT_DIR="${1:-.}"
RESTART_DELAY="${RESTART_DELAY:-5}"
PROJECT_NAME="$(basename "$PROJECT_DIR")"
LOG_FILE="/tmp/cli-${PROJECT_NAME}.log"
OUTPUT_FILE="/tmp/claude-output-${PROJECT_NAME}.log"

cd "$PROJECT_DIR" || { echo "[run-cli] Cannot cd to $PROJECT_DIR"; exit 1; }

# Project identity for the helyx HTTP MCP server: expanded into the
# X-Helyx-Project header via ${HELYX_PROJECT_PATH} in the mcp config, so the
# bot links this CLI's transport to the right session deterministically.
export HELYX_PROJECT_PATH="$(pwd -P)"

echo "[run-cli] Project: $PROJECT_DIR"
echo "[run-cli] Log: $LOG_FILE"

HELYX_DIR="$(dirname "$(dirname "$(realpath "$0")")")"
# shellcheck source=lib/session-env.sh
source "$HELYX_DIR/scripts/lib/session-env.sh"

# Load shared API keys from helyx .env (GROQ_API_KEY, OPENAI_API_KEY, etc.),
# then the project's own keys on top. Already-set vars are kept, to avoid
# overriding Docker-injected values like DATABASE_URL.
load_env "$HELYX_DIR/.env" && echo "[run-cli] Loaded helyx .env"
if [ "$PROJECT_DIR" != "$HELYX_DIR" ] && [ -f ".env" ]; then
  load_env ".env" project_env_allowed && echo "[run-cli] Loaded project .env"
fi

# --- Provider / model resolution -------------------------------------------
#
# Must run AFTER the .env loads above, because its whole job is to override
# what they set. helyx .env exports ANTHROPIC_API_KEY and load_env uses
# "only if unset" semantics, so a project .env cannot override it — without
# the explicit unset the helper emits, the real Anthropic key would be sent
# to a third-party endpoint.
#
# Prints nothing for a project with no selection, so unconfigured projects
# launch exactly as before. Never echo the evaluated output: it carries the
# provider token.
# Run from helyx's directory: bun reads bunfig.toml and .env from wherever it is
# started, and those of the project are not helyx's to run.
_provider_env="$(cd "$HELYX_DIR" && bun "$HELYX_DIR/scripts/resolve-provider-env.ts" "$HELYX_PROJECT_PATH" 2>/dev/null)"
if [ -n "$_provider_env" ]; then
  eval "$_provider_env"
  unset _provider_env
  echo "[run-cli] Provider config applied: ${ANTHROPIC_BASE_URL:-anthropic default}${ANTHROPIC_MODEL:+ · $ANTHROPIC_MODEL}"
fi

MAX_RESTARTS_IN_WINDOW="${MAX_RESTARTS_IN_WINDOW:-10}"
RESTART_WINDOW_SECONDS="${RESTART_WINDOW_SECONDS:-300}"
PROJECT_NAME="$(basename "${PROJECT_DIR:-$(pwd)}")"
STATE_FILE="/tmp/helyx-restart-${PROJECT_NAME}.state"

# Detect if we're inside tmux
IN_TMUX="${TMUX:-}"

if [ -z "$IN_TMUX" ]; then
  echo "[run-cli] Not in tmux — capturing output to $OUTPUT_FILE"
fi

while true; do
  # --- Restart rate limiter ---
  _now=$(date +%s)
  if [ -f "$STATE_FILE" ]; then
    _win_start=$(sed -n '1p' "$STATE_FILE")
    _count=$(sed -n '2p' "$STATE_FILE")
    _win_start="${_win_start:-0}"
    _count="${_count:-0}"
    if [ $(( _now - _win_start )) -gt "$RESTART_WINDOW_SECONDS" ]; then
      # Window expired — reset
      printf '%s\n%s\n' "$_now" "1" > "$STATE_FILE"
    elif [ "$_count" -ge "$MAX_RESTARTS_IN_WINDOW" ]; then
      # Escalate and stop
      echo "[run-cli] ESCALATION: restarted ${_count} times in ${RESTART_WINDOW_SECONDS}s — stopping" >&2
      mkdir -p "${PROJECT_DIR}/logs/restart-failures"
      _marker="${PROJECT_DIR}/logs/restart-failures/${PROJECT_NAME}-$(date +%s).failed"
      if [ -n "${TMUX_PANE:-}" ]; then
        tmux capture-pane -p -t "$TMUX_PANE" 2>/dev/null | tail -50 > "$_marker" || true
      else
        tail -50 "${LOG_FILE:-/dev/null}" > "$_marker" 2>/dev/null || true
      fi
      if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${SUPERVISOR_CHAT_ID:-}" ]; then
        _project_db_id=$(psql "${DATABASE_URL:-}" -t -c "SELECT id FROM projects WHERE path='${PROJECT_DIR}'" 2>/dev/null | tr -d ' \n' || true)
        # A restart loop on a project with a custom provider is most often a bad
        # or expired token — the endpoint rejects auth, claude exits, the wrapper
        # retries. Name the provider so the operator checks the key first
        # instead of debugging the session.
        _prov_hint=""
        if [ -n "${ANTHROPIC_BASE_URL:-}" ]; then
          _prov_hint="\\n\\nПроект использует провайдера: ${ANTHROPIC_BASE_URL}${ANTHROPIC_MODEL:+ (${ANTHROPIC_MODEL})}.\\nЧастая причина — неверный или истёкший ключ: проверь его в /providers."
        fi
        _tg_body="{\"chat_id\":\"${SUPERVISOR_CHAT_ID}\",\"text\":\"🚨 ${PROJECT_NAME}: Claude Code перезапустился ${_count} раз за ${RESTART_WINDOW_SECONDS}сек — остановлен.\\nТребуется ручной запуск.${_prov_hint}\""
        if [ -n "${SUPERVISOR_TOPIC_ID:-}" ]; then
          _tg_body="${_tg_body},\"message_thread_id\":${SUPERVISOR_TOPIC_ID}"
        fi
        if [ -n "${_project_db_id:-}" ]; then
          _tg_body="${_tg_body},\"reply_markup\":{\"inline_keyboard\":[[{\"text\":\"🔄 Запустить вручную\",\"callback_data\":\"sup:start_by_pid:${_project_db_id}\"}]]}"
        fi
        _tg_body="${_tg_body}}"
        curl -s -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
          -H "Content-Type: application/json" \
          -d "$_tg_body" > /dev/null || echo "[run-cli] Telegram escalation failed" >&2
      fi
      exit 0
    else
      printf '%s\n%s\n' "$_win_start" "$(( _count + 1 ))" > "$STATE_FILE"
    fi
  else
    printf '%s\n%s\n' "$_now" "1" > "$STATE_FILE"
  fi
  # --- End restart rate limiter ---

  # Resume the most recent conversation for this directory when one exists —
  # a restart (crash, OOM-kill, proj_start) should pick up where the session
  # left off, not start blank. --continue's "no prior session" behavior is
  # undocumented, so this only ever passes it when a transcript already sits
  # under ~/.claude/projects/<encoded-path>, keeping a brand-new project's
  # very first launch on the well-defined plain-start path.
  _claude_transcript_dir="$HOME/.claude/projects/$(echo "$HELYX_PROJECT_PATH" | tr '/' '-')"
  CONTINUE_FLAG=""
  if [ -d "$_claude_transcript_dir" ] && ls "$_claude_transcript_dir"/*.jsonl >/dev/null 2>&1; then
    CONTINUE_FLAG="--continue"
  fi
  # Manual escape hatch: force resuming one specific transcript (e.g. recovering
  # a session after an unrelated restart picked up the wrong "most recent" one).
  if [ -n "${RESUME_SESSION_ID:-}" ]; then
    CONTINUE_FLAG="--resume ${RESUME_SESSION_ID}"
  fi

  echo "[run-cli] Starting claude at $(date '+%Y-%m-%d %H:%M:%S')${CONTINUE_FLAG:+ (resuming: $CONTINUE_FLAG)}" | tee -a "$LOG_FILE"

  # Claude Code updates itself between launches. The first start on a new version
  # sends one Telegram message. In the background, so it never delays a session.
  (cd "$HELYX_DIR" && exec bun scripts/check-claude-version.ts) >> "$LOG_FILE" 2>&1 < /dev/null &

  CHANNEL_LOG_FILE="/tmp/channel-${PROJECT_NAME}.log"
  export CHANNEL_LOG_FILE

  # helyx-channel is loaded here, and only here, via --mcp-config rather than
  # Claude Code's global (-s user) registration. Anything else that happens to
  # run `claude` on this host — a subagent, `keryx shell`, a one-shot
  # `claude -p` — does not pass this flag and does not get this server, so it
  # cannot land on a project's remote session at all. That was the 2026-09
  # keryx incident: a stray invocation found this server globally, contended
  # for the live session's lease, and (before channel/session.ts's own fix)
  # force-stole it. `helyx mcp-register` / `setup` write this file from .env.
  _channel_mcp_config="$HELYX_DIR/.helyx-channel.mcp.json"

  if [ -z "$IN_TMUX" ]; then
    # Outside tmux: capture terminal output via script for monitoring
    > "$OUTPUT_FILE"  # truncate
    script -qfc "env $SESSION_ENV_UNSET CHANNEL_SOURCE=remote claude $CONTINUE_FLAG --mcp-config '$_channel_mcp_config' --dangerously-load-development-channels server:helyx-channel" "$OUTPUT_FILE"
    EXIT_CODE=$?
  else
    # Inside tmux: watch for the "development channels" warning prompt and auto-confirm.
    # Checks immediately, then every 0.5s for up to 60s (120 iterations).
    # Stops as soon as the prompt is confirmed or Claude moves past it.
    PANE="${TMUX_PANE}"
    (
      for i in $(seq 1 120); do
        out=$(tmux capture-pane -t "$PANE" -p 2>/dev/null)
        if echo "$out" | grep -q "Enter to confirm"; then
          tmux send-keys -t "$PANE" "" Enter
          break
        fi
        # Already past the prompt (running or exited) — stop watching
        if echo "$out" | grep -q "Listening for channel\|run-cli\] Exited"; then
          break
        fi
        sleep 0.5
      done
    ) &
    CONFIRM_PID=$!
    env $SESSION_ENV_UNSET CHANNEL_SOURCE=remote claude $CONTINUE_FLAG --mcp-config "$_channel_mcp_config" --dangerously-load-development-channels server:helyx-channel
    EXIT_CODE=$?
    # Clean up the confirm watcher if Claude exited before it finished
    kill "$CONFIRM_PID" 2>/dev/null
  fi

  echo "[run-cli] Exited with code $EXIT_CODE at $(date '+%Y-%m-%d %H:%M:%S')" | tee -a "$LOG_FILE"

  # Clean exit — don't restart
  if [ $EXIT_CODE -eq 0 ]; then
    rm -f "$STATE_FILE"
    echo "[run-cli] Clean exit, stopping."
    break
  fi

  echo "[run-cli] Restarting in ${RESTART_DELAY}s..." | tee -a "$LOG_FILE"
  sleep "$RESTART_DELAY"
done
