/**
 * Re-running install.sh over an existing installation.
 *
 * The script runs for real, against a local repository standing in for GitHub
 * and with docker, bun and claude replaced by stubs.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const INSTALLER = readFileSync(join(import.meta.dir, "../../install.sh"), "utf8");
let root: string, origin: string, target: string, calls: string;

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout.toString().trim();
}

function release(version: string, files: Record<string, string> = {}): void {
  for (const [name, text] of Object.entries({ VERSION: version, ...files })) writeFileSync(join(origin, name), text);
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", version);
  git(origin, "tag", version);
}

function install(version: string) {
  const script = join(root, "install.sh");
  writeFileSync(script, INSTALLER.replace(/^REPO=.*$/m, `REPO="file://${origin}"`));
  const proc = Bun.spawnSync(["bash", script], {
    env: { PATH: `${root}/bin:${process.env.PATH}`, HOME: root, HELYX_DIR: target, HELYX_VERSION: version, CALLS: calls },
  });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "helyx-install-"));
  origin = join(root, "origin");
  target = join(root, "helyx");
  calls = join(root, "calls");
  mkdirSync(origin);
  mkdirSync(join(root, "bin"));
  for (const name of ["docker", "bun", "claude", "opencode"]) {
    const path = join(root, "bin", name);
    writeFileSync(path, `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n`);
    chmodSync(path, 0o755);
  }
  git(origin, "init", "-q", "-b", "main");
  // As shipped before the lockfile was committed: ignored, and present on disk.
  release("v1.0.0", { ".gitignore": ".env\nbun.lock\n" });
  git(root, "clone", "-q", "--branch", "v1.0.0", "--depth", "1", `file://${origin}`, target);
  writeFileSync(join(target, ".env"), "A=1\n");
  writeFileSync(join(target, "bun.lock"), "generated locally");
  release("v1.1.0", { ".gitignore": ".env\n", "bun.lock": "locked" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("install.sh over a release checkout", () => {
  test("moves to the requested release, keeps .env and installs the locked versions", () => {
    const { code, out } = install("v1.1.0");

    expect(out).toContain("version v1.1.0");
    expect(code).toBe(0);
    expect(readFileSync(join(target, "VERSION"), "utf8")).toBe("v1.1.0");
    expect(readFileSync(join(target, "bun.lock"), "utf8")).toBe("locked");
    expect(readFileSync(join(target, ".env"), "utf8")).toBe("A=1\n");
    expect(git(target, "status", "--porcelain")).toBe("");
    expect(readFileSync(calls, "utf8")).toContain("bun install --frozen-lockfile");
  });

  test("stops before touching the image when the code cannot be updated", () => {
    writeFileSync(join(target, "VERSION"), "edited by hand");
    const { code, out } = install("v1.1.0");

    expect(code).toBe(1);
    expect(out).toContain("Could not update the code");
    expect(readFileSync(join(target, "VERSION"), "utf8")).toBe("edited by hand");
    expect(existsSync(calls) ? readFileSync(calls, "utf8") : "").not.toContain("docker pull");
  });

  test("a checkout on a branch is pulled", () => {
    rmSync(target, { recursive: true });
    git(root, "clone", "-q", `file://${origin}`, target);
    writeFileSync(join(target, ".env"), "A=1\n");
    release("v1.2.0");

    expect(install("v1.2.0").code).toBe(0);
    expect(readFileSync(join(target, "VERSION"), "utf8")).toBe("v1.2.0");
    expect(git(target, "symbolic-ref", "--short", "HEAD")).toBe("main");
  });
});
