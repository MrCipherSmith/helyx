#!/bin/bash
# Is the Claude Code session that fired this hook one that helyx started?
# Sourced by the hook scripts; covered by tests/unit/helyx-session.test.ts.
#
# The hooks are registered globally, so they fire for every `claude` this user
# runs, and the bot finds a session by its working folder alone. Without this
# check, a session started by hand in a project's folder answers in that
# project's topic and closes the turn of helyx's own session there.
#
# run-cli.sh and `helyx open` start claude with CHANNEL_SOURCE set, and hooks
# inherit it. So does a `claude -p` that such a session runs itself; Claude Code
# marks those with an sdk-* entrypoint, while helyx's sessions are interactive.
started_by_helyx() {
  [ -n "${CHANNEL_SOURCE:-}" ] || return 1
  case "${CLAUDE_CODE_ENTRYPOINT:-}" in
    sdk-*) return 1 ;;
  esac
  return 0
}
