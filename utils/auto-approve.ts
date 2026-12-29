/**
 * What tapping "Always" on a permission request allows from then on.
 *
 * One tap used to store `Bash(*)` for every project, so approving `git status`
 * approved every later shell command. A shell command is now remembered as
 * itself, and every rule is stored for the project it was asked in.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * The rule for this request, or null when it must not be remembered.
 *
 * Null covers commands whose text is not the whole truth. Claude Code elides
 * long input, masks credentials and folds newlines to spaces before relaying a
 * prompt, so two different commands can arrive as the same string. An elided or
 * masked command is refused, and so is one with `#`: after folding, a comment
 * and the line below it cannot be told apart.
 */
export function alwaysPattern(toolName: string, input: Record<string, unknown> | null): string | null {
  if (toolName !== "Bash") {
    // MCP tools are matched by plain name, everything else as ToolName(*).
    return toolName.startsWith("mcp__") ? toolName : `${toolName}(*)`;
  }
  const command = typeof input?.command === "string" ? input.command.trim() : "";
  if (!command || /⋯|…|\[REDACTED\]|\(value unserializable\)|#/.test(command)) return null;
  return bashRule(command);
}

/** Exact-match rule. `=` keeps it apart from Claude Code's own glob syntax. */
function bashRule(command: string): string {
  return `Bash(=${command})`;
}

/** Whether a stored exact rule covers this command. */
export function matchesExactBashRule(rules: ReadonlySet<string>, toolName: string, input: Record<string, unknown>): boolean {
  if (toolName !== "Bash") return false;
  const rule = alwaysPattern(toolName, input);
  return rule !== null && rules.has(rule);
}

/** True for rules only `matchesExactBashRule` may interpret; globbing one would widen it. */
export function isExactBashRule(rule: string): boolean {
  return rule.startsWith("Bash(=");
}

/** Where a project's rules live, using Claude Code's own path encoding. */
export function projectRulesPath(claudeDir: string, projectPath: string): string {
  return join(claudeDir, "projects", projectPath.replace(/\//g, "-"), "settings.local.json");
}

/** Add `pattern` to the project's rules. Other settings in the file are kept. */
export async function storeAlwaysRule(claudeDir: string, projectPath: string, pattern: string): Promise<void> {
  const path = projectRulesPath(claudeDir, projectPath);
  let settings: { permissions?: { allow?: string[] } } = {};
  try {
    settings = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    // Only a missing file starts empty. Overwriting one that failed to parse
    // would throw away the operator's settings.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  settings.permissions ??= {};
  settings.permissions.allow ??= [];
  if (settings.permissions.allow.includes(pattern)) return;
  settings.permissions.allow.push(pattern);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(settings, null, 2) + "\n");
}
