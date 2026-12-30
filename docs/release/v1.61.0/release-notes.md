# Helyx v1.61.0 Release Notes

**Released:** 2026-12-30

A daily cleanup of what agents leave in your projects, summaries through an API
you choose, and fixes for what the v1.60.0 update exposed.

## Before you upgrade

- **The daily cleanup is on by default.** It deletes agent worktrees and tool
  caches that nobody touched for 7 days and that hold nothing unique, and asks
  about the rest. See what it would delete first:
  `bun scripts/workspace-cleanup.ts` prints a list and deletes nothing. If the
  update restarts the supervisor within a few hours after 09:30 host time, the
  first cleanup runs within minutes. `WORKSPACE_CLEANUP_AT=off` turns it off.
- **Use the terminal for this restart, not the Telegram button.** The button is
  still handled by the old daemon, which does not restart itself.

## What's New

### Daily cleanup of worktrees and caches

- Folders that are safe to delete go without a question, and a report arrives in
  the helyx topic.
- Uncommitted files, commits that are on no remote and other doubts become a card
  with 🗑 and 📌 for each folder, at most two cards a day.
- Branches and stashes are never deleted, and a folder that changed after the
  question stays.

It needs `SUPERVISOR_CHAT_ID`.

### Summaries through your own API

`SUMMARIZE_API_KEY` and `SUMMARIZE_API_MODEL` send summaries, project facts and
memory deduplication to an OpenAI-compatible API: OpenRouter by default, or
another one through `SUMMARIZE_API_BASE_URL`. Text is checked for secrets first,
and nothing is sent when the check fails or cannot run.

### Fixes

- A Claude Code session you start by hand in a project's folder no longer posts
  its answers and questions to that project's topic.
- Memory deduplication works without an Anthropic key, and an update to a memory
  no longer creates a duplicate.
- A full restart includes the admin daemon, so the supervisor no longer stays on
  old code.
- Undelivered messages older than 8 days are listed in the project's topic after
  a restart instead of being handed to Claude.

### Documentation

The README has new sections on updating and on the cleanup. The guides now cover
polling, the summary API, local Russian speech and the current restart commands.

The full list is in `CHANGELOG.md`.

## Upgrade

In the helyx folder on the host:

```bash
helyx backup
git fetch --tags && git checkout v1.61.0
bun install --frozen-lockfile
bun scripts/workspace-cleanup.ts   # preview, deletes nothing
helyx mcp-register
helyx full-restart
```

Coming from a version before v1.60.0, read the
[v1.60.0 notes](../v1.60.0/release-notes.md) first.

`full-restart` interrupts the bot and every session. Migration v62 runs when the
bot starts.

## PRs

[#145](https://github.com/MrCipherSmith/helyx/pull/145) — fixes after the v1.60.0 update, summary API.
[#146](https://github.com/MrCipherSmith/helyx/pull/146) — neutral project names in examples.
[#147](https://github.com/MrCipherSmith/helyx/pull/147) — daily cleanup.
