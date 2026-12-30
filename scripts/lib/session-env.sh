#!/bin/bash
# Which variables a Claude Code session is started with.
# Sourced by scripts/run-cli.sh; covered by tests/unit/session-env.test.ts.

# Names a project's own .env may set.
#
# A project directory can come from anywhere, and some variables decide how the
# session itself runs: NODE_OPTIONS and LD_PRELOAD load code into it,
# ANTHROPIC_BASE_URL chooses who receives the conversation, RESUME_SESSION_ID
# ends up on claude's command line. So a project may only supply API keys, tokens
# and the model. Anything else is the operator's decision: list the names in
# HELYX_PROJECT_ENV_ALLOW in helyx's own .env.
project_env_allowed() {
  local key="$1" name
  for name in ${HELYX_PROJECT_ENV_ALLOW//,/ }; do
    [ "$name" = "$key" ] && return 0
  done
  case "$key" in
    ANTHROPIC_MODEL) return 0 ;;
    ANTHROPIC_*|CLAUDE_*) return 1 ;;
  esac
  [[ "$key" =~ ^[A-Z][A-Z0-9_]*_(API_KEY|TOKEN)$ ]]
}

# load_env FILE [FILTER]
#
# Export KEY=value lines, keeping any variable that is already set. FILTER is a
# function that says whether a name is acceptable.
#
# The name is checked before anything else touches it: bash evaluates an array
# subscript inside ${!key}, so an unchecked name can run a command.
load_env() {
  local envfile="$1" filter="${2:-}" line key skipped=""
  [ -f "$envfile" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ ^[[:space:]]*# ]] && continue  # skip comments
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [ -n "$filter" ] && ! "$filter" "$key"; then
      skipped="$skipped $key"
      continue
    fi
    [ -n "${!key:-}" ] || export "$key=${line#*=}" 2>/dev/null
  done < "$envfile"
  if [ -n "$skipped" ]; then
    echo "[run-cli] Not loaded from $envfile:$skipped"
    echo "[run-cli] To allow a name, add it to HELYX_PROJECT_ENV_ALLOW in helyx's .env"
  fi
  return 0
}

# helyx's own credentials, which a session has no use for. The channel gets its
# database URL and bot token from .helyx-channel.mcp.json instead.
#
# This keeps them out of the environment every command Claude runs inherits. It
# is not a sandbox: the files they come from belong to the same user.
#
# CLAUDE_CODE_ENTRYPOINT is Claude Code's own, and an interactive session keeps an
# inherited value: a restart run from `claude -p` would make every session look
# like one to scripts/lib/helyx-session.sh.
SESSION_ENV_UNSET="-u CLAUDE_CODE_ENTRYPOINT -u TELEGRAM_BOT_TOKEN -u DATABASE_URL -u POSTGRES_PASSWORD -u JWT_SECRET -u TELEGRAM_WEBHOOK_SECRET"
