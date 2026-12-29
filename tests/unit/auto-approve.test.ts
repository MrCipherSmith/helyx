/** What "Always" remembers, and what a remembered rule then lets through. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alwaysPattern, projectRulesPath, storeAlwaysRule } from "../../utils/auto-approve.ts";
import { PermissionHandler } from "../../channel/permissions.ts";
import { isValidProjectName } from "../../utils/project-name.ts";

const PROJECT = "/home/u/demo";
let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "helyx-rules-")); });
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function handlerFor(projectPath: string): Promise<PermissionHandler> {
  const handler = new PermissionHandler({ homeDir: home, projectPath } as never, undefined as never);
  await handler.loadAutoApproveRules();
  return handler;
}

describe("alwaysPattern", () => {
  test("remembers a shell command as itself", () => {
    expect(alwaysPattern("Bash", { command: " git status " })).toBe("Bash(=git status)");
  });

  test("remembers other tools by name", () => {
    expect(alwaysPattern("Edit", {})).toBe("Edit(*)");
    expect(alwaysPattern("mcp__x__y", null)).toBe("mcp__x__y");
  });

  test("does not remember a command whose text is incomplete", () => {
    for (const command of ["", "cat a ⋯ b", "cat a…", "curl -H [REDACTED]", "ls # note rm x"]) {
      expect(alwaysPattern("Bash", { command })).toBeNull();
    }
    expect(alwaysPattern("Bash", null)).toBeNull();
  });
});

describe("a stored rule", () => {
  test("allows that command, in that project, and nothing else", async () => {
    await storeAlwaysRule(join(home, ".claude"), PROJECT, "Bash(=git log *)");
    const here = await handlerFor(PROJECT);
    const elsewhere = await handlerFor("/home/u/other");

    expect(here.isAutoApproved("Bash", { command: "git log *" })).toBe(true);
    expect(here.isAutoApproved("Bash", { command: "git log x; rm -rf ~" })).toBe(false);
    expect(here.isAutoApproved("Bash")).toBe(false);
    expect(elsewhere.isAutoApproved("Bash", { command: "git log *" })).toBe(false);
  });

  test("a rule for every shell command, written by an operator, still works", async () => {
    await storeAlwaysRule(join(home, ".claude"), "/home/u/open", "Bash(*)");
    expect((await handlerFor("/home/u/open")).isAutoApproved("Bash", { command: "anything" })).toBe(true);
  });

  test("keeps the other settings and is written once", async () => {
    const dir = join(home, "keep");
    const path = projectRulesPath(dir, PROJECT);
    await storeAlwaysRule(dir, PROJECT, "Edit(*)");
    writeFileSync(path, JSON.stringify({ env: { A: "1" }, permissions: { deny: ["Read(x)"], allow: ["Edit(*)"] } }));
    await storeAlwaysRule(dir, PROJECT, "Edit(*)");
    await storeAlwaysRule(dir, PROJECT, "Write(*)");

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      env: { A: "1" },
      permissions: { deny: ["Read(x)"], allow: ["Edit(*)", "Write(*)"] },
    });
  });

  test("never replaces a settings file it cannot read", async () => {
    const dir = join(home, "broken");
    await storeAlwaysRule(dir, PROJECT, "Edit(*)");
    const path = projectRulesPath(dir, PROJECT);
    writeFileSync(path, "{ not json");

    await expect(storeAlwaysRule(dir, PROJECT, "Write(*)")).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe("{ not json");
  });
});

test("a project name cannot carry shell syntax", () => {
  for (const ok of ["helyx", "my project", "a.b_c-1"]) expect(isValidProjectName(ok)).toBe(true);
  for (const bad of ["", 'a"b', "a;b", "$(id)", "a`b", "a/b", "a\nb", null, 5]) expect(isValidProjectName(bad)).toBe(false);
});
