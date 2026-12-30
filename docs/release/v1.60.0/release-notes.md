# Helyx v1.60.0 Release Notes

**Released:** 2026-12-30

Local Russian speech from Sber, proof that Claude received a message, and the
fixes of the December 2026 project review. Several of the fixes close security
holes, so update soon if helyx is reachable from the internet.

## Before you upgrade

- **`/mcp` now needs a token.** Older versions accepted it without a login. If a
  tunnel or proxy publishes helyx, close it until the upgrade is done, then
  publish only the paths in the Cloudflare guide.
- **English may lose its voice.** `auto` speaks English only with an English
  Piper voice. It used to fall back to Kokoro and Groq.
- **A private chat with no session selected no longer talks to the LLM.** Send
  `/standalone` once to keep that.
- **The desktop dashboard is hidden.** Set `ENABLE_DESKTOP_DASHBOARD=true` to
  bring it back. The Mini App is unchanged.

## What's New

### Local Russian speech, opt-in

- **Recognition:** `GIGA_ASR_MODEL_DIR` makes GigaAM-v4 the first recognizer, so
  a voice message it can handle stays on the machine. Groq and local Whisper
  remain as fallbacks. The model loads on the first voice message and gives its
  memory (about 1.1 GB) back after 15 idle minutes.
- **Voice:** `GIGA_ENGINE` makes GigaEdge the first Russian voice, with Piper and
  Yandex behind it.

Both are off until their variables are set. `.env.example` lists them.

### Know what is happening

- ⚡ now means that Claude has your message, not only that it was sent.
- A morning digest in the supervisor topic says who is waiting for you.
- Review findings arrive as a card with Fix and Skip buttons. Turn projects on in
  `/reviewers_auto`; their diffs go to every reviewer you enabled.
- One message tells you when Claude Code changes version.

### Safety and reliability

- Reply text is checked for secrets before a remote service rewrites or reads it.
- Claude can no longer approve its own skills, and "Always" covers one project
  instead of all of them.
- Sessions start without helyx's own credentials in their environment.
- Stop and Start no longer repeat messages that were already answered, and an
  unanswered question is re-sent once instead of every ten minutes.
- Re-running `install.sh` updates an existing installation.

The full list is in `CHANGELOG.md`.

## Upgrade

Update the code, then on the host:

```bash
helyx mcp-register
helyx full-restart
```

`full-restart` interrupts the bot and every session. Migrations v58 to v61 run
automatically when the bot starts.

"Always allow" rules saved by older versions stay in force. Look for `Bash(*)` in
`~/.claude/settings.local.json` and `~/.claude/projects/*/settings.local.json`,
and remove it if you do not want it.

## PRs

[#135](https://github.com/MrCipherSmith/helyx/pull/135) — Giga speech.
[#136](https://github.com/MrCipherSmith/helyx/pull/136),
[#137](https://github.com/MrCipherSmith/helyx/pull/137) — review findings and outbound checks.
[#138](https://github.com/MrCipherSmith/helyx/pull/138) — delivery proof.
[#139](https://github.com/MrCipherSmith/helyx/pull/139) — Claude Code versions.
[#140](https://github.com/MrCipherSmith/helyx/pull/140) — morning digest.
[#141](https://github.com/MrCipherSmith/helyx/pull/141) — review card.
[#142](https://github.com/MrCipherSmith/helyx/pull/142) — cuts.
