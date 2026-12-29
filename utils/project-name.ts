/**
 * What a project may be called.
 *
 * The name becomes a tmux window and is interpolated, inside double quotes,
 * into shell commands run by the host daemon. Every way of creating a project
 * and every command that uses the name has to agree on this one rule.
 */
const PROJECT_NAME_RE = /^[a-zA-Z0-9_\-. ]+$/;

export function isValidProjectName(name: unknown): name is string {
  return typeof name === "string" && PROJECT_NAME_RE.test(name);
}
