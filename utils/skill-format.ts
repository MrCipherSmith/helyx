/**
 * The skill file format — the parts more than one module has to agree about.
 *
 * A skill's name was validated in three places and its inline-shell token
 * recognised in two, each with its own copy of the pattern. Both belong to the
 * format itself rather than to any one reader.
 */

/**
 * What a skill may be called: lowercase, starting with a letter, up to 64
 * characters of letters, digits and hyphens.
 *
 * The shape is a directory name — a skill lives at
 * `~/.claude/skills/<name>/SKILL.md`, so the rule is also a path-safety rule, which is why it forbids rather than escapes.
 */
const SKILL_NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name);
}

/**
 * An inline-shell token: ``!`command` ``.
 *
 * The preprocessor detects and expands these when a skill file is loaded.
 */
export const INLINE_SHELL_TOKEN = /!`[^`\n]+`/;

/** The same token with capture and `g`, for expansion rather than detection. */
export function inlineShellTokens(): RegExp {
  // A fresh instance per call: a `g` regex carries `lastIndex`, and sharing one
  // between an expansion loop and anything else makes the second caller start
  // wherever the first stopped.
  return /!`([^`\n]+)`/g;
}
