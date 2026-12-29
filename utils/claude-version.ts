/**
 * Which Claude Code versions this host has run, and what to say about a new one.
 *
 * helyx depends on parts of Claude Code that come with no compatibility promise:
 * the development-channels flag, the wording of its prompts, the transcript
 * format. Claude Code updates itself, so when one of those changes helyx stops
 * working and nothing points at the update. scripts/check-claude-version.ts
 * uses this to send one Telegram message per new version.
 */

import { mkdirSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** The version in `claude --version` output ("2.1.352 (Claude Code)"), or null. */
export function parseClaudeVersion(output: string): string | null {
  const first = output.trim().split(/\s+/)[0] ?? "";
  return VERSION_RE.test(first) ? first : null;
}

export type VersionNote =
  | { status: "known" }
  /** The first version recorded on this host: nothing to compare it with. */
  | { status: "baseline" }
  | { status: "new"; previous: string };

/**
 * Record that `version` is starting, and say whether this host has run it before.
 *
 * One empty file per version, created exclusively: a bounce starts every session
 * at the same moment, and exactly one of them may report the new version. The
 * file's mtime is the last start, which is how `previous` is found.
 */
export function noteClaudeVersion(dir: string, version: string): VersionNote {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, version);
  try {
    writeFileSync(file, "", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const now = new Date();
    utimesSync(file, now, now);
    return { status: "known" };
  }
  const [previous] = readdirSync(dir)
    .filter((name) => name !== version && VERSION_RE.test(name))
    .map((name) => ({ name, usedAt: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.usedAt - a.usedAt);
  return previous ? { status: "new", previous: previous.name } : { status: "baseline" };
}

/** Undo `noteClaudeVersion`, so that the next start reports the version again. */
export function forgetClaudeVersion(dir: string, version: string): void {
  unlinkSync(join(dir, version));
}

/** The command that puts `version` back, for the way this `claude` was installed. */
export function rollbackCommand(version: string, claudePath: string): string {
  return claudePath.includes("/node_modules/")
    ? `npm install -g @anthropic-ai/claude-code@${version}`
    : `claude install ${version}`;
}

export function newVersionMessage(version: string, previous: string, claudePath: string): string {
  return [
    `🆕 Claude Code: ${previous} → ${version}`,
    "",
    "На этом хосте helyx с такой версией ещё не работал. Напишите любому проекту и проверьте, что ответ приходит.",
    "",
    "Если не приходит, верните прошлую версию на хосте и перезапустите сессии:",
    rollbackCommand(previous, claudePath),
    "helyx bounce",
    "",
    "Что изменилось: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md",
  ].join("\n");
}

/**
 * Put Claude Code on the stable release channel. Mutates `settings`, the parsed
 * ~/.claude/settings.json, and returns whether it changed.
 *
 * A channel that is already chosen stays, `latest` included. The minimum is the
 * installed version: stable is about a week behind, and without a minimum the
 * switch would move this host back to an older version.
 */
export function useStableChannel(settings: Record<string, unknown>, installed: string): boolean {
  if (settings.autoUpdatesChannel !== undefined) return false;
  settings.autoUpdatesChannel = "stable";
  settings.minimumVersion ??= installed;
  return true;
}
