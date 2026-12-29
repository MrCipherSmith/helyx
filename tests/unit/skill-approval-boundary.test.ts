/** An agent can read the skills already saved, and has no way to add, approve or curate one. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("neither MCP server offers a way to create, approve or curate a skill", () => {
  for (const file of ["mcp/server.ts", "mcp/tools.ts", "channel/tools.ts"]) {
    const source = readFileSync(join(import.meta.dir, "../..", file), "utf8");
    expect(source).toContain("skill_view");
    expect(source).not.toMatch(/propose_skill|save_skill|curator_|approveSkill|INSERT INTO agent_created_skills/);
  }
});
