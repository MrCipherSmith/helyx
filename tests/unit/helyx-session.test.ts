/** Which sessions the global Claude Code hooks speak for. The scripts are run as Claude Code runs them. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS = join(import.meta.dir, "../../scripts");
let dir: string;
let sent: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "helyx-hooks-"));
  sent = join(dir, "sent");
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, ".claude/helyx-hook-curl.conf"), "");
  writeFileSync(join(dir, "transcript.jsonl"), "{}\n");
  // Stands in for the bot: records what the hook would have posted.
  writeFileSync(join(dir, "bin/curl"), `#!/bin/bash\nprintf '%s\\n' "$@" > "${sent}"\n`);
  chmodSync(join(dir, "bin/curl"), 0o755);
});
beforeEach(() => rmSync(sent, { force: true }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What the hook posted, or null when it stayed silent. */
function fire(script: string, env: Record<string, string>): string | null {
  const proc = Bun.spawnSync(["bash", join(SCRIPTS, script)], {
    stdin: Buffer.from(JSON.stringify({ transcript_path: join(dir, "transcript.jsonl") })),
    env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, ...env },
    cwd: dir,
  });
  expect(proc.exitCode).toBe(0);
  return existsSync(sent) ? readFileSync(sent, "utf8") : null;
}

const HELYX: Record<string, Record<string, string>> = {
  "started by run-cli.sh": { CHANNEL_SOURCE: "remote", CLAUDE_CODE_ENTRYPOINT: "cli" },
  "started by helyx open": { CHANNEL_SOURCE: "local", CLAUDE_CODE_ENTRYPOINT: "cli" },
  "on a Claude Code that names no entrypoint": { CHANNEL_SOURCE: "remote" },
};
const OTHERS: Record<string, Record<string, string>> = {
  "started by hand": { CLAUDE_CODE_ENTRYPOINT: "cli" },
  "a claude -p run by a helyx session": { CHANNEL_SOURCE: "remote", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" },
};

describe("the Stop hook marks", () => {
  const posted = (env: Record<string, string>) => {
    const line = fire("save-session-facts.sh", env)!.split("\n").find((l) => l.startsWith("{"))!;
    return JSON.parse(line);
  };
  for (const [name, env] of Object.entries(HELYX)) {
    test(`a session ${name} as helyx's`, () => {
      expect(posted(env)).toEqual({ transcript_path: join(dir, "transcript.jsonl"), project_path: expect.any(String), helyx_session: true });
    });
  }
  for (const [name, env] of Object.entries(OTHERS)) {
    test(`${name} as not helyx's`, () => expect(posted(env).helyx_session).toBe(false));
  }
});

for (const script of ["ask-question-hook.sh", "pre-compact-hook.sh"]) {
  describe(script, () => {
    for (const [name, env] of Object.entries(HELYX)) {
      test(`reaches the bot from a session ${name}`, () => expect(fire(script, env)).not.toBeNull());
    }
    for (const [name, env] of Object.entries(OTHERS)) {
      test(`stays silent for ${name}`, () => expect(fire(script, env)).toBeNull());
    }
  });
}

test("a session does not inherit an entrypoint from whoever restarted helyx", () => {
  const proc = Bun.spawnSync(["bash", "-c", `source "$1"; env $SESSION_ENV_UNSET env`, "_", join(SCRIPTS, "lib/session-env.sh")], {
    env: { PATH: process.env.PATH ?? "", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" },
  });
  expect(proc.stdout.toString()).not.toContain("CLAUDE_CODE_ENTRYPOINT");
});
