// Shared handler logic for the skill_view MCP tool — used by both
// `mcp/tools.ts` (Claude Code subprocess MCP) and `channel/tools.ts`
// (host-side dispatch).
//
// Two sources: SKILL.md files on disk, whose inline shell is expanded, and
// skills already saved in agent_created_skills, which are returned verbatim.
// Creating and curating the latter has been removed; the rows are kept.

import { isValidSkillName } from "./skill-format.ts";
import {
  expandInlineShell,
  hasInlineShellTokens,
  parseFrontmatter,
} from "./skill-preprocessor.ts";

export interface SkillSqlContext {
  // Tagged-template SQL function (postgres.js).
  sql: any;
}

export function getSkillsDir(): string {
  return process.env.CLAUDE_SKILLS_DIR ?? `${process.env.HOME}/.claude/skills`;
}

export async function handleSkillView(
  rawSkillName: unknown,
  ctx: SkillSqlContext,
): Promise<string> {
  const skillName = String(rawSkillName ?? "");
  // B-06: path-traversal guard — reject anything outside the kebab-case grammar
  // before either filesystem or SQL access.
  if (!isValidSkillName(skillName)) {
    return JSON.stringify({ error: "invalid skill name", name: skillName });
  }

  const skillsDir = getSkillsDir();
  const startTime = Date.now();

  // 1) Postgres-backed agent-created skill takes precedence.
  const pgSkills = await ctx.sql`
    SELECT name, description, body FROM agent_created_skills
    WHERE name = ${skillName} AND status = 'active'
    LIMIT 1
  `;

  if (pgSkills.length > 0) {
    const row = pgSkills[0] as {
      name: string;
      description: string;
      body: string;
    };

    // FR-C-7: increment use_count + last_used_at. Awaited so transient pool
    // exhaustion surfaces in logs rather than silently dropping increments.
    try {
      await ctx.sql`
        UPDATE agent_created_skills
        SET use_count = use_count + 1, last_used_at = now()
        WHERE name = ${skillName}
      `;
    } catch (err) {
      console.warn("[skill_view] use_count update failed:", err);
    }

    // The body is returned as stored: inline shell tokens are never run and the
    // body is never written to the skills directory, where Claude Code's own
    // loader could run them. An agent wrote this text, so loading it must not
    // execute anything. Only skill files the operator put on disk are expanded.
    return JSON.stringify({
      name: row.name,
      description: row.description,
      body: row.body,
      frontmatter: {},
    });
  }

  // 2) Filesystem skill (goodai-base, demo, native Claude Code skills).
  const skillPath = `${skillsDir}/${skillName}/SKILL.md`;
  const file = Bun.file(skillPath);
  if (!(await file.exists())) {
    return JSON.stringify({ error: "skill not found", name: skillName });
  }

  const raw = await file.text();

  // FR-A-8 fast path: no tokens → byte-identical to native loader, no log.
  if (!hasInlineShellTokens(raw)) {
    const { frontmatter, body } = parseFrontmatter(raw);
    return JSON.stringify({
      name: skillName,
      description: frontmatter.description ?? "",
      body,
      frontmatter,
    });
  }

  const expanded = await expandInlineShell(raw);
  const { frontmatter } = parseFrontmatter(raw);
  const durationMs = Date.now() - startTime;

  ctx.sql`
    INSERT INTO skill_preprocess_log
      (skill_name, duration_ms, shell_count, errors_count, first_error)
    VALUES
      (${skillName}, ${durationMs}, ${expanded.shellCount}, ${expanded.errorsCount}, ${expanded.firstError ?? null})
  `.catch((err: unknown) =>
    console.warn("[skill_view] preprocess log failed:", err),
  );

  return JSON.stringify({
    name: skillName,
    description: frontmatter.description ?? "",
    body: expanded.body,
    frontmatter,
  });
}

/** Active skills left in the database from when agents could propose them. */
export async function listAgentSkills(sql: SkillSqlContext["sql"]): Promise<
  Array<{ name: string; description: string; status: string }>
> {
  return sql`
    SELECT name, description, status
    FROM agent_created_skills
    WHERE status = 'active'
    ORDER BY last_used_at DESC
  `;
}
