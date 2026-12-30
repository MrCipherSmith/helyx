/** Behaviour that lives in SQL, checked against a real database. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseAvailable, provisionTestDatabase, type TestDatabase } from "../fixtures/test-db.ts";
import { requeueUnansweredForProject } from "../../services/requeue-on-stop.ts";
import { PERMISSION_STALE_AFTER_MS, PermissionService } from "../../services/permission-service.ts";
import { SessionManager } from "../../channel/session.ts";
import { checkChannelHeartbeat, checkHungSessions, checkStuckQueue, forwardStuckMessages } from "../../scripts/supervisor.ts";
import { installFakeFetch } from "../fixtures/fake-fetch.ts";
import { projectRulesPath } from "../../utils/auto-approve.ts";

const availability = await databaseAvailable();
const describeWithDb = availability.available ? describe : describe.skip;

describeWithDb("with a database", () => {
  let db: TestDatabase;
  let dir: string;
  let projectId: number;
  let sessionId: number;

  beforeAll(async () => {
    db = await provisionTestDatabase();
    dir = mkdtempSync(join(tmpdir(), "helyx-findings-"));
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.sql`DELETE FROM permission_requests`;
    await db.sql`DELETE FROM message_queue`;
    await db.sql`DELETE FROM messages`;
    await db.sql`DELETE FROM sessions WHERE id <> 0`;
    await db.sql`DELETE FROM projects`;
    // Named after itself, as every project added through the bot or the CLI is.
    const [project] = await db.sql`
      INSERT INTO projects (name, path, tmux_session_name) VALUES ('demo', '/p/demo', 'demo') RETURNING id`;
    projectId = project!.id;
    const [session] = await db.sql`
      INSERT INTO sessions (name, project, project_path, project_id, client_id, source, status)
      VALUES ('demo', 'demo', '/p/demo', ${projectId}, 'c1', 'remote', 'active') RETURNING id`;
    sessionId = session!.id;
  });

  async function queued(content: string, opts: { delivered: boolean; claimedMinAgo: number | null; chat?: string }): Promise<string> {
    const claimed = opts.claimedMinAgo === null ? null : new Date(Date.now() - opts.claimedMinAgo * 60_000);
    const [row] = await db.sql`
      INSERT INTO message_queue (session_id, chat_id, from_user, content, delivered, claimed_at, created_at)
      VALUES (${sessionId}, ${opts.chat ?? "1"}, 'u', ${content}, ${opts.delivered}, ${claimed}, NOW() - INTERVAL '20 minutes')
      RETURNING id`;
    return String(row!.id);
  }
  const reply = (minAgo: number, chat = "1") => db.sql`
    INSERT INTO messages (session_id, chat_id, role, content, created_at)
    VALUES (${sessionId}, ${chat}, 'assistant', 'done', ${new Date(Date.now() - minAgo * 60_000)})`;

  describe("stopping a project", () => {
    test("returns only the message that was not answered, marked", async () => {
      const answered = await queued("deploy it", { delivered: true, claimedMinAgo: 15 });
      await reply(10);
      const open = await queued("then test", { delivered: true, claimedMinAgo: 5 });

      expect(await requeueUnansweredForProject(db.sql, projectId)).toBe(1);

      const rows = await db.sql`SELECT id, delivered, claimed_at, content FROM message_queue ORDER BY id`;
      expect(rows.find((r) => String(r.id) === answered)!.delivered).toBe(true);
      const again = rows.find((r) => String(r.id) === open)!;
      expect(again.delivered).toBe(false);
      expect(again.claimed_at).toBeNull();
      expect(again.content).toContain("then test");
      expect(again.content).toContain("Re-queued");
    });

    test("a reply in another chat does not count, and the marker is added once", async () => {
      await queued("question", { delivered: true, claimedMinAgo: 5 });
      await reply(1, "2");

      await requeueUnansweredForProject(db.sql, projectId);
      await db.sql`UPDATE message_queue SET delivered = true`;
      expect(await requeueUnansweredForProject(db.sql, projectId)).toBe(1);

      const [row] = await db.sql`SELECT content FROM message_queue`;
      expect(row!.content.match(/Re-queued/g)).toHaveLength(1);
    });
  });

  test("a new channel takes back messages its predecessor claimed and never delivered", async () => {
    await queued("lost", { delivered: false, claimedMinAgo: 5 });
    await db.sql`UPDATE sessions SET lease_owner = NULL, lease_expires_at = NULL`;
    const manager = new SessionManager({
      sql: db.sql, projectName: "demo", projectPath: "/p/demo", channelSource: "remote",
      botApiUrl: "http://127.0.0.1:1", idleTimeoutMs: 900_000,
    });

    expect(await manager.releaseOrphanedClaims()).toBe(0); // no lease yet
    await manager.resolve();
    expect(manager.sessionId).toBe(sessionId);
    expect(await manager.releaseOrphanedClaims()).toBe(1);
    expect((await db.sql`SELECT claimed_at FROM message_queue`)[0]!.claimed_at).toBeNull();

    // And one that lost the lease does not switch its successor off.
    await db.sql`UPDATE sessions SET lease_owner = 'successor', status = 'active' WHERE id = ${sessionId}`;
    expect(await manager.renewLease()).toBe(false);
    await manager.markDisconnected();
    expect((await db.sql`SELECT status FROM sessions WHERE id = ${sessionId}`)[0]!.status).toBe("active");
  });

  test("the supervisor sees a project whose tmux name is its own", async () => {
    await queued("nobody took this", { delivered: false, claimedMinAgo: null });
    await db.sql`UPDATE sessions SET lease_expires_at = NOW() - INTERVAL '1 hour' WHERE id = ${sessionId}`;
    await db.sql`
      INSERT INTO active_status_messages (key, chat_id, message_id, project_name, session_id, started_at, updated_at)
      VALUES ('k', '1', 1, 'demo', ${sessionId}, NOW() - INTERVAL '2 hours', NOW() - INTERVAL '2 hours')`;
    // Rows each check read, minus the bookkeeping queries that ask for something else.
    const seen: string[] = [];
    const spy = new Proxy(db.sql, {
      apply(target, self, args: unknown[]) {
        const query = Reflect.apply(target, self, args);
        const text = Array.isArray(args[0]) ? (args[0] as string[]).join("?") : "";
        const check = /JOIN projects p ON/.test(text);
        if (!check) return query;
        return (query as Promise<unknown[]>).then((rows) => { if (rows.length) seen.push(text); return rows; });
      },
    });
    const { http, restore } = installFakeFetch();
    http.program("api.telegram.org", { json: { ok: true, result: { message_id: 1 } } });
    try {
      for (const check of [checkHungSessions, checkStuckQueue, checkChannelHeartbeat]) {
        seen.length = 0;
        await check(spy);
        expect({ check: check.name, found: seen.length > 0 }).toEqual({ check: check.name, found: true });
      }
      await db.sql`UPDATE message_queue SET forwarded_at = NULL, delivered = false, created_at = NOW() - INTERVAL '3 hours'`;
      for (const args of [[], [sessionId]] as [number?][]) {
        seen.length = 0;
        await db.sql`UPDATE message_queue SET forwarded_at = NULL, delivered = false`;
        await forwardStuckMessages(spy, ...args);
        expect(seen.length).toBe(1);
      }
    } finally {
      restore();
    }
  });

  describe("answering a permission request", () => {
    const request = (id: string, tool: string, pattern: string | null, minAgo = 0) => db.sql`
      INSERT INTO permission_requests (id, session_id, chat_id, tool_name, description, always_pattern, created_at)
      VALUES (${id}, ${sessionId}, '1', ${tool}, 'd', ${pattern}, ${new Date(Date.now() - minAgo * 60_000)})`;

    test("only the first answer counts, and only from its own chat", async () => {
      const service = new PermissionService(db.sql);
      await request("abcde", "Bash", null);

      expect(await service.answer("abcde", "allow", "999")).toBeNull();
      expect((await service.answer("abcde", "deny", "1"))?.tool_name).toBe("Bash");
      expect(await service.answer("abcde", "allow", "1")).toBeNull();
      const [row] = await db.sql`SELECT status, response FROM permission_requests`;
      expect(row).toMatchObject({ status: "rejected", response: "deny" });
    });

    test("Always stores the rule for the project, and says when it could not", async () => {
      const service = new PermissionService(db.sql);
      await request("one", "Bash", "Bash(=git status)");
      await request("two", "Bash", null);

      expect((await service.answerAlways("one", dir))?.remembered).toBe(true);
      expect((await service.answerAlways("two", dir))?.remembered).toBe(false);
      expect(await service.answerAlways("one", dir)).toBeNull();

      const rules = JSON.parse(readFileSync(projectRulesPath(dir, "/p/demo"), "utf8"));
      expect(rules.permissions.allow).toEqual(["Bash(=git status)"]);
      expect(await db.sql`SELECT 1 FROM permission_requests WHERE status = 'approved'`).toHaveLength(2);
    });

    test("a bot restart keeps a request someone is still waiting on", async () => {
      await request("live", "Bash", null, 5);
      await request("dead", "Bash", null, 20);

      expect(await new PermissionService(db.sql).expireStale(PERMISSION_STALE_AFTER_MS)).toBe(1);
      const [row] = await db.sql`SELECT status FROM permission_requests WHERE id = 'live'`;
      expect(row!.status).toBe("pending");
    });
  });

  describe("backup and restore", () => {
    /**
     * Runs what the scripts would run inside the container on this machine.
     *
     * Never spawnSync: it freezes this process, and with it any database pool
     * that is logging in at that moment. Postgres makes DROP DATABASE wait for
     * that login, up to its 60-second authentication timeout.
     */
    async function run(script: string, args: string[]) {
      const url = new URL(db.url);
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "docker"), `#!/bin/bash
if [ "$1" = ps ]; then echo helyx-postgres-1; exit; fi
shift; [ "$1" = -i ] && shift; shift
if [ "$1" = pg_dump ]; then
  echo "pg_dump: warning: noise" >&2
  # The container's pg_dump always matches its server. This machine's may be
  # newer, and since 17 it sets a parameter that older servers do not know.
  set -o pipefail
  "$@" | sed '/^SET transaction_timeout = 0;$/d'
  exit
fi
exec "$@"
`);
      chmodSync(join(bin, "docker"), 0o755);
      const proc = Bun.spawn(["bash", join(import.meta.dir, "../../scripts", script), ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: `${bin}:${process.env.PATH}`, HOME: dir, DB_NAME: db.name, DB_USER: decodeURIComponent(url.username),
          PGHOST: url.hostname, PGPORT: url.port || "5432", PGPASSWORD: decodeURIComponent(url.password),
        },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ]);
      return { code, out: stdout + stderr };
    }

    const tools = Bun.which("pg_dump") && Bun.which("psql");
    test.skipIf(!tools)("a backup restores, and a bad file changes nothing", async () => {
      await reply(1);
      const made = await run("backup-db.sh", []);
      expect(made.out).toContain("[backup] OK");
      const folder = join(dir, "backups/helyx");
      const file = join(folder, readdirSync(folder)[0]!);

      // Refused while anything is connected, this test's own pool included.
      const busy = await run("restore-db.sh", [file, "--yes"]);
      expect(busy.code).toBe(1);
      expect(busy.out).toContain("connection(s) still use");

      await db.sql`DELETE FROM messages`;
      const url = db.url;
      await db.sql.end();
      const postgres = (await import("postgres")).default;

      const bad = join(dir, "bad.sql.gz");
      writeFileSync(bad, Bun.gzipSync(new TextEncoder().encode("CREATE TABLE x (id int);\nnot sql;\n")));
      expect((await run("restore-db.sh", [bad, "--yes"])).out).toContain("is unchanged");

      const restored = await run("restore-db.sh", [file, "--yes"]);
      expect(restored.out).toContain("[restore] OK");
      const previous = /kept in '([^']+)'/.exec(restored.out)![1]!;

      const after = postgres(url, { max: 1 });
      try {
        expect(await after`SELECT content FROM messages`).toHaveLength(1);
        const names = (await after`SELECT datname FROM pg_database WHERE datname LIKE ${db.name + "%"}`).map((r) => r.datname);
        expect(names.sort()).toEqual([db.name, previous].sort());
      } finally {
        await after.unsafe(`DROP DATABASE "${previous}"`);
        await after.end();
      }
      expect(existsSync(file)).toBe(true);
    }, 60_000);
  });
});
