# Claude Code versions

helyx relies on parts of Claude Code that can change in any release: the
`--dangerously-load-development-channels` flag, the text of its prompts, the
transcript format. Claude Code also updates itself. Two things keep an update
from breaking helyx unnoticed.

## The stable channel

`helyx setup` and `helyx mcp-register` add this to `~/.claude/settings.json`:

```json
{
  "autoUpdatesChannel": "stable",
  "minimumVersion": "<the installed version>"
}
```

`stable` is [typically about a week behind](https://code.claude.com/docs/en/setup#configure-release-channel)
and skips releases with major regressions. Security fixes and support for new
models arrive later too. The minimum keeps the switch from moving you back to an
older version.

If `autoUpdatesChannel` is already set, to `latest` or anything else, helyx
leaves both settings alone.

Homebrew, apt, dnf and apk installations ignore this setting; there the channel
is the package or the repository you installed from.

## The new-version message

Before each launch `scripts/run-cli.sh` starts `scripts/check-claude-version.ts`
in the background. It compares `claude --version` with the versions this host
has already run. A new one produces one message in the supervisor topic
(`SUPERVISOR_CHAT_ID`, `SUPERVISOR_TOPIC_ID`), however many sessions start at
once. If Telegram cannot be reached, the next start tries again.

The first version ever recorded is the baseline and is not reported. The record
is `~/.claude/helyx-claude-versions/`, one empty file per version. Delete a file
to be told about that version again.

The message means "check this", not "this is broken": helyx does not know
whether a version works.

## Going back

1. Run the command from the message: `claude install <version>`, or
   `npm install -g @anthropic-ai/claude-code@<version>` for an npm installation.
2. Stop the next update from undoing it: in `~/.claude/settings.json`, set
   `"env": { "DISABLE_AUTOUPDATER": "1" }`.
3. Restart the sessions: `helyx bounce`.

Remove `DISABLE_AUTOUPDATER` once helyx works with the newer version.
