/**
 * Runs the real script against stand-ins for systemctl, tmux and pgrep. Without
 * them it would find and kill the admin daemon of the machine running the suite.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adminDaemonRestartScript } from "../../scripts/restart-admin-daemon.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "restart-daemon-"));
  await mkdir(join(root, "bin"));
  await mkdir(join(root, "scripts"));
  await stub("tmux", "echo 4242");
  await stub("pgrep", "exit 1");
  await cgroup(4242, "/user.slice/user@1000.service/app.slice/helyx-tmux.scope");
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function stub(name: string, body: string) {
  const path = join(root, "bin", name);
  await writeFile(path, `#!/bin/bash\necho "${name} $*" >> '${root}/calls'\n${body}\n`);
  await chmod(path, 0o755);
}
async function cgroup(pid: number, path: string) {
  await mkdir(join(root, "proc", String(pid)), { recursive: true });
  await writeFile(join(root, "proc", String(pid), "cgroup"), `0::${path}\n`);
}
const systemctl = (state: string) => stub("systemctl", `[ "$2" = is-active ] && echo ${state}; exit 0`);

async function run() {
  await stub("fakebun", `echo started > '${root}/started'`);
  const script = adminDaemonRestartScript({ botDir: root, bunBin: join(root, "bin", "fakebun") })
    .replaceAll("/tmp/admin-daemon.log", join(root, "daemon.log"));
  const proc = Bun.spawn(["bash", "-c", script], {
    env: { PATH: `${join(root, "bin")}:/usr/bin:/bin`, PROC_ROOT: join(root, "proc") },
    stdout: "pipe", stderr: "pipe",
  });
  const output = await new Response(proc.stdout).text();
  const code = await proc.exited;
  const calls = await readFile(join(root, "calls"), "utf8");
  await Bun.sleep(200);
  const started = await Bun.file(join(root, "started")).exists();
  return { code, output, calls, started };
}

describe("restarting the admin daemon", () => {
  test("goes through systemd when the unit runs it", async () => {
    await systemctl("active");
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.calls).toContain("systemctl --user restart --no-block helyx-admin.service");
    expect(r.started).toBe(false);
  });

  test("refuses when the tmux server lives inside the unit: the sessions would die with it", async () => {
    await systemctl("active");
    await cgroup(4242, "/user.slice/user@1000.service/app.slice/helyx-admin.service");
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.output).toContain("NOT restarted");
    expect(r.calls).not.toContain("restart --no-block");
  });

  test("without the unit, stops the running process and starts a new one", async () => {
    await systemctl("inactive");
    const old = Bun.spawn(["sleep", "60"]);
    await stub("pgrep", `echo ${old.pid}`);
    await cgroup(old.pid, "/user.slice/user-1000.slice/session-3.scope");
    const r = await run();
    await old.exited;
    expect(old.signalCode).toBe("SIGTERM");
    expect(r.code).toBe(0);
    expect(r.started).toBe(true);
  });

  test("leaves a daemon alone that some other service manages", async () => {
    await systemctl("inactive");
    const old = Bun.spawn(["sleep", "60"]);
    await stub("pgrep", `echo ${old.pid}`);
    await cgroup(old.pid, "/system.slice/system-helyx.slice/helyx@me.service");
    const r = await run();
    expect(old.exitCode).toBeNull();
    old.kill();
    expect(r.code).toBe(1);
    expect(r.output).toContain("helyx@me.service");
    expect(r.started).toBe(false);
  });
});

describe("full restart includes the daemon", () => {
  const body = async (file: string, label: string) => {
    const source = await Bun.file(new URL(`../../${file}`, import.meta.url)).text();
    const start = source.indexOf(`case "${label}": {`);
    return source.slice(start, source.indexOf('\n  case "', start + 1) === -1 ? start + 4000 : source.indexOf('\n  case "', start + 1));
  };

  test("from the terminal, after the sessions are back", async () => {
    const cli = await body("cli.ts", "full-restart");
    expect(cli.indexOf("restart-admin-daemon.ts")).toBeGreaterThan(cli.indexOf("await tmuxStart()"));
  });

  test("from Telegram, after the row is closed — the restart ends the pipeline", async () => {
    const source = await Bun.file(new URL("../../scripts/admin-daemon.ts", import.meta.url)).text();
    const at = source.indexOf('case "full_restart": {');
    const inner = source.slice(at).match(/const inner =\n([\s\S]*?);\n/)![1];
    // Evaluate the template with stand-ins, then run it as bash would.
    const script = new Function("BOT_DIR", "bunBin", "CLI", "finish", "daemon", "row", `return ${inner}`)(
      root, join(root, "bin", "b"), "CLI", "FINISH", "DAEMON", { id: 7 },
    ).replace("/tmp/helyx-full-restart.log", join(root, "log"));
    await stub("sleep", "");
    await stub("b", '[ "$1" = CLI ] && exit 3; exit 0');
    for (const [docker, expected] of [
      ["exit 0", ["b CLI bounce", "b FINISH 7 3", "b DAEMON"]],
      ["exit 1", ["b FINISH 7 1"]],
    ] as const) {
      await writeFile(join(root, "calls"), "");
      await stub("docker", docker);
      await Bun.spawn(["bash", "-c", script], { env: { PATH: `${join(root, "bin")}:/usr/bin:/bin` } }).exited;
      const calls = (await readFile(join(root, "calls"), "utf8")).split("\n").filter((l) => l.startsWith("b "));
      expect(calls).toEqual([...expected]);
    }
  });
});
