/** The variables run-cli.sh lets into a session. Driven through bash, because the rules are bash. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIB = join(import.meta.dir, "../../scripts/lib/session-env.sh");
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "helyx-env-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function load(contents: string, filter = "", env: Record<string, string> = {}) {
  const file = join(dir, ".env");
  writeFileSync(file, contents);
  const proc = Bun.spawnSync(["bash", "-c", `source "$1"; load_env "$2" $3 >&2; env -0`, "_", LIB, file, filter], {
    env: { PATH: process.env.PATH ?? "", ...env },
    cwd: dir,
  });
  const vars = Object.fromEntries(proc.stdout.toString().split("\0").filter(Boolean).map((l) => {
    const at = l.indexOf("=");
    return [l.slice(0, at), l.slice(at + 1)];
  }));
  return { vars, log: proc.stderr.toString() };
}

describe("load_env", () => {
  test("reads values, comments and a last line without a newline", () => {
    const { vars } = load("# note\n\nA=1\nURL=postgres://u:p@h/db?x=y\nLAST=z");
    expect(vars).toMatchObject({ A: "1", URL: "postgres://u:p@h/db?x=y", LAST: "z" });
  });

  test("keeps what is already set", () => {
    expect(load("A=file", "", { A: "shell" }).vars.A).toBe("shell");
  });

  test("never evaluates a name", () => {
    load("x[$(touch pwned)]=1\nPATH[$(touch pwned)]=1\n$(touch pwned)=1\n");
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });
});

describe("a project's own .env", () => {
  test("may bring keys, tokens and a model", () => {
    const { vars } = load("OPENAI_API_KEY=k\nGITHUB_TOKEN=t\nANTHROPIC_MODEL=m\n", "project_env_allowed");
    expect(vars).toMatchObject({ OPENAI_API_KEY: "k", GITHUB_TOKEN: "t", ANTHROPIC_MODEL: "m" });
  });

  test("may not decide how the session runs, and the skipped names are reported", () => {
    const names = [
      "NODE_OPTIONS", "LD_PRELOAD", "BASH_ENV", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN", "RESUME_SESSION_ID", "HELYX_PROJECT_ENV_ALLOW", "HTTPS_PROXY",
    ];
    const { vars, log } = load(names.map((n) => `${n}=x`).join("\n"), "project_env_allowed");
    for (const name of names) {
      expect(vars[name]).toBeUndefined();
      expect(log).toContain(name);
    }
  });

  test("may set what the operator listed", () => {
    const { vars } = load("AWS_PROFILE=p\nAWS_REGION=r\nOTHER=o\n", "project_env_allowed", {
      HELYX_PROJECT_ENV_ALLOW: "AWS_PROFILE, AWS_REGION",
    });
    expect(vars).toMatchObject({ AWS_PROFILE: "p", AWS_REGION: "r" });
    expect(vars.OTHER).toBeUndefined();
  });
});

test("claude is started without helyx's credentials, inside tmux and out", () => {
  const runCli = readFileSync(join(import.meta.dir, "../../scripts/run-cli.sh"), "utf8");
  const launches = runCli.split("\n").filter((l) => /CHANNEL_SOURCE=remote claude/.test(l));
  expect(launches).toHaveLength(2);
  for (const line of launches) expect(line).toContain("env $SESSION_ENV_UNSET CHANNEL_SOURCE=remote claude");

  const proc = Bun.spawnSync(["bash", "-c", `source "$1"; env $SESSION_ENV_UNSET env`, "_", LIB], {
    env: {
      PATH: process.env.PATH ?? "", TELEGRAM_BOT_TOKEN: "s", DATABASE_URL: "s", POSTGRES_PASSWORD: "s",
      JWT_SECRET: "s", TELEGRAM_WEBHOOK_SECRET: "s", OPENAI_API_KEY: "kept",
    },
  });
  const out = proc.stdout.toString();
  expect(out).toContain("OPENAI_API_KEY=kept");
  expect(out).not.toMatch(/TELEGRAM_|DATABASE_URL|POSTGRES_PASSWORD|JWT_SECRET/);
});
