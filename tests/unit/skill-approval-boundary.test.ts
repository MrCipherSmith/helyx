/** Approving a proposed skill is the operator's decision, so Claude is given no tool for it. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("neither MCP server offers a way to approve a skill", () => {
  for (const file of ["mcp/server.ts", "mcp/tools.ts", "channel/tools.ts"]) {
    const source = readFileSync(join(import.meta.dir, "../..", file), "utf8");
    expect(source).toContain("propose_skill");
    expect(source).not.toMatch(/save_skill|approveSkill|rejectSkill/);
  }
});
