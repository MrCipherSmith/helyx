import postgres from "postgres";
import { CONFIG } from "../config.ts";

export const sql = postgres(CONFIG.DATABASE_URL, {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 10,
});

// --- Migration framework ---

interface Migration {
  version: number;
  name: string;
  up: (tx: postgres.TransactionSql) => Promise<void>;
  // Optional rollback. Not invoked automatically — exists so `git revert` of a
  // schema-changing PR can be paired with a manual rollback step. Migrations
  // without `down` are forward-only.
  down?: (tx: postgres.TransactionSql) => Promise<void>;
}

/**
 * The connection to migrate. Defaults to this module's own.
 *
 * Passed in rather than assumed, so the migrations can be applied to a
 * throwaway database in-process. They used to be reachable only by spawning
 * `bun memory/db.ts` against another `DATABASE_URL` — which works, and means
 * every migration body in this file runs where no coverage tool can see it and
 * no test can assert on the result.
 */
async function ensureVersionTable(sql: postgres.Sql): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS schema_versions (
      version INT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
}

async function getCurrentVersion(sql: postgres.Sql): Promise<number> {
  const [row] = await sql`SELECT max(version)::int as v FROM schema_versions`;
  return row?.v ?? 0;
}

async function applyMigration(m: Migration, sql: postgres.Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await m.up(tx);
    await tx`INSERT INTO schema_versions (version, name) VALUES (${m.version}, ${m.name})`;
  });
  console.log(`[db] migration ${m.version}: ${m.name}`);
}

// --- Migrations ---

const migrations: Migration[] = [
  {
    version: 1,
    name: "baseline schema",
    up: async (tx) => {
      await tx`CREATE EXTENSION IF NOT EXISTS vector`;

      await tx`
        CREATE TABLE IF NOT EXISTS sessions (
          id SERIAL PRIMARY KEY,
          name TEXT,
          project_path TEXT,
          client_id TEXT UNIQUE NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          metadata JSONB DEFAULT '{}',
          connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          last_active TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;

      await tx`
        INSERT INTO sessions (id, name, project_path, client_id, status)
        VALUES (0, 'standalone', NULL, '__standalone__', 'active')
        ON CONFLICT (id) DO NOTHING
      `;

      await tx`SELECT setval('sessions_id_seq', GREATEST((SELECT MAX(id) FROM sessions), 1))`;

      await tx`
        CREATE TABLE IF NOT EXISTS chat_sessions (
          chat_id TEXT PRIMARY KEY,
          active_session_id INT NOT NULL REFERENCES sessions(id) DEFAULT 0
        )
      `;

      await tx`
        CREATE TABLE IF NOT EXISTS messages (
          id BIGSERIAL PRIMARY KEY,
          session_id INT NOT NULL REFERENCES sessions(id) DEFAULT 0,
          chat_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          metadata JSONB DEFAULT '{}',
          project_path TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_messages_session_chat ON messages(session_id, chat_id, created_at)`;
      await tx`CREATE INDEX IF NOT EXISTS idx_messages_project_path ON messages(project_path, chat_id, created_at)`;

      await tx.unsafe(`
        CREATE TABLE IF NOT EXISTS memories (
          id BIGSERIAL PRIMARY KEY,
          source TEXT NOT NULL,
          session_id INT REFERENCES sessions(id),
          chat_id TEXT,
          type TEXT NOT NULL,
          content TEXT NOT NULL,
          tags TEXT[] DEFAULT '{}',
          project_path TEXT,
          embedding vector(${CONFIG.VECTOR_DIMENSIONS}),
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await tx`CREATE INDEX IF NOT EXISTS idx_memories_source ON memories(source)`;
      await tx`CREATE INDEX IF NOT EXISTS idx_memories_tags ON memories USING gin(tags)`;
      await tx`CREATE INDEX IF NOT EXISTS idx_memories_session ON memories(session_id)`;
      await tx`CREATE INDEX IF NOT EXISTS idx_memories_project_path ON memories(project_path)`;
      // HNSW index for fast approximate nearest-neighbor search on embeddings.
      // Default pgvector HNSW params: m=16 (max connections per node), ef_construction=64 (build-time search width).
      // Increase m and ef_construction for higher recall at the cost of build time and memory.
      // At query time, SET hnsw.ef_search (default 40) to trade speed for accuracy.
      await tx`CREATE INDEX IF NOT EXISTS idx_memories_embedding ON memories USING hnsw (embedding vector_cosine_ops)`;

      await tx`
        CREATE TABLE IF NOT EXISTS message_queue (
          id BIGSERIAL PRIMARY KEY,
          session_id INT NOT NULL REFERENCES sessions(id),
          chat_id TEXT NOT NULL,
          from_user TEXT NOT NULL,
          content TEXT NOT NULL,
          message_id TEXT,
          delivered BOOLEAN NOT NULL DEFAULT false,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_queue_session ON message_queue(session_id, delivered, created_at)`;

      await tx`
        CREATE TABLE IF NOT EXISTS permission_requests (
          id TEXT PRIMARY KEY,
          session_id INT NOT NULL,
          chat_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          description TEXT NOT NULL,
          response TEXT,
          message_id INT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;

      await tx`
        CREATE TABLE IF NOT EXISTS api_request_stats (
          id BIGSERIAL PRIMARY KEY,
          session_id INT REFERENCES sessions(id),
          chat_id TEXT,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          operation TEXT NOT NULL,
          duration_ms INT NOT NULL,
          status TEXT NOT NULL,
          input_tokens INT,
          output_tokens INT,
          total_tokens INT,
          error_message TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_api_stats_created ON api_request_stats(created_at)`;
      await tx`CREATE INDEX IF NOT EXISTS idx_api_stats_session ON api_request_stats(session_id)`;

      await tx`
        CREATE TABLE IF NOT EXISTS transcription_stats (
          id BIGSERIAL PRIMARY KEY,
          session_id INT REFERENCES sessions(id),
          chat_id TEXT,
          provider TEXT NOT NULL,
          duration_ms INT NOT NULL,
          audio_duration_sec INT,
          status TEXT NOT NULL,
          error_message TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_transcription_stats_created ON transcription_stats(created_at)`;

      await tx`
        CREATE TABLE IF NOT EXISTS request_logs (
          id BIGSERIAL PRIMARY KEY,
          session_id INT REFERENCES sessions(id),
          chat_id TEXT NOT NULL,
          level TEXT NOT NULL DEFAULT 'info',
          stage TEXT NOT NULL,
          message TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_request_logs_session_created ON request_logs(session_id, created_at)`;
    },
  },
  {
    version: 2,
    name: "message_queue NOTIFY trigger",
    up: async (tx) => {
      // Trigger sends NOTIFY with session_id as channel name
      // channel.ts listens on `message_queue_{session_id}` for instant wake
      await tx.unsafe(`
        CREATE OR REPLACE FUNCTION notify_message_queue() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_notify('message_queue_' || NEW.session_id, NEW.id::text);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await tx.unsafe(`
        DROP TRIGGER IF EXISTS message_queue_notify ON message_queue;
        CREATE TRIGGER message_queue_notify
          AFTER INSERT ON message_queue
          FOR EACH ROW EXECUTE FUNCTION notify_message_queue();
      `);
    },
  },
  {
    version: 3,
    name: "add cli_type and cli_config to sessions",
    up: async (tx) => {
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cli_type TEXT NOT NULL DEFAULT 'claude'`;
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cli_config JSONB NOT NULL DEFAULT '{}'`;
      await tx`UPDATE sessions SET cli_type = 'claude' WHERE cli_type IS NULL OR cli_type = ''`;
      await tx`CREATE INDEX IF NOT EXISTS idx_sessions_cli_type ON sessions(cli_type)`;
    },
  },
  {
    version: 4,
    name: "add project and source columns to sessions",
    up: async (tx) => {
      // project: basename of the project dir (e.g. "keryx")
      // source: "remote" | "local" | "standalone"
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS project TEXT`;
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'standalone'`;

      // Backfill: standalone session
      await tx`UPDATE sessions SET project = NULL, source = 'standalone' WHERE id = 0`;

      // Backfill existing named sessions from project_path
      await tx`
        UPDATE sessions
        SET project = regexp_replace(project_path, '^.+/', ''),
            source = CASE
              WHEN name LIKE '% · remote%' THEN 'remote'
              WHEN name LIKE '% · local%'  THEN 'local'
              ELSE 'local'
            END
        WHERE id != 0 AND project_path IS NOT NULL AND project IS NULL
      `;

      await tx`CREATE INDEX IF NOT EXISTS idx_sessions_project_source ON sessions(project, source)`;
    },
  },
  {
    version: 5,
    name: "admin_commands table",
    up: async (tx) => {
      await tx`
        CREATE TABLE IF NOT EXISTS admin_commands (
          id BIGSERIAL PRIMARY KEY,
          command TEXT NOT NULL,
          payload JSONB NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'pending',
          result TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          executed_at TIMESTAMPTZ
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_admin_commands_status ON admin_commands(status, created_at)`;
    },
  },
  {
    version: 6,
    name: "projects table",
    up: async (tx) => {
      await tx`
        CREATE TABLE IF NOT EXISTS projects (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          path TEXT NOT NULL UNIQUE,
          tmux_session_name TEXT NOT NULL,
          config JSONB NOT NULL DEFAULT '{}',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_projects_path ON projects(path)`;
      await tx`CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name)`;
    },
  },
  {
    version: 7,
    name: "archival TTL + session project_id + status vocab",
    up: async (tx) => {
      // Soft-delete columns for archival
      await tx`ALTER TABLE messages ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`;
      await tx`CREATE INDEX IF NOT EXISTS idx_messages_archived ON messages(archived_at) WHERE archived_at IS NOT NULL`;

      await tx`ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`;
      await tx`CREATE INDEX IF NOT EXISTS idx_permission_requests_archived ON permission_requests(archived_at) WHERE archived_at IS NOT NULL`;

      // Link sessions to projects
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS project_id INT REFERENCES projects(id)`;
      await tx`CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id)`;

      // Enforce one remote session per project
      await tx`CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_project_remote ON sessions(project_id) WHERE source = 'remote'`;

      // Migrate old 'disconnected' status to new vocabulary:
      // remote sessions: inactive, local sessions: terminated
      await tx`UPDATE sessions SET status = 'inactive'   WHERE source = 'remote' AND status = 'disconnected'`;
      await tx`UPDATE sessions SET status = 'terminated' WHERE source = 'local'  AND status = 'disconnected'`;
    },
  },
  {
    version: 8,
    name: "memories type index",
    up: async (tx) => {
      await tx`CREATE INDEX IF NOT EXISTS idx_memories_type_project ON memories(type, project_path)`;
    },
  },
  {
    version: 9,
    name: "memories archived_at for TTL",
    up: async (tx) => {
      await tx`ALTER TABLE memories ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`;
      await tx`CREATE INDEX IF NOT EXISTS idx_memories_archived_at ON memories(archived_at) WHERE archived_at IS NOT NULL`;
    },
  },
  {
    version: 10,
    name: "permission_requests status column",
    up: async (tx) => {
      await tx`ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending'`;
      // Backfill from existing response column
      await tx`UPDATE permission_requests SET status = 'approved' WHERE response = 'allow'`;
      await tx`UPDATE permission_requests SET status = 'rejected' WHERE response = 'deny'`;
      // Rows with no response older than 10 minutes are expired
      await tx`UPDATE permission_requests SET status = 'expired' WHERE response IS NULL AND created_at < NOW() - INTERVAL '10 minutes'`;
      await tx`CREATE INDEX IF NOT EXISTS idx_permissions_status ON permission_requests(status)`;
    },
  },
  {
    version: 11,
    name: "message_queue attachments column",
    up: async (tx) => {
      await tx`ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS attachments JSONB`;
    },
  },
  {
    version: 12,
    name: "session lease columns",
    up: async (tx) => {
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS lease_owner VARCHAR(100)`;
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ`;
    },
  },
  {
    version: 13,
    name: "forum topics support",
    up: async (tx) => {
      // Per-project forum topic (thread) ID
      await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS forum_topic_id INTEGER`;
      await tx`CREATE INDEX IF NOT EXISTS idx_projects_forum_topic ON projects(forum_topic_id) WHERE forum_topic_id IS NOT NULL`;

      // Global bot config: stores forum_chat_id and other runtime settings
      await tx`
        CREATE TABLE IF NOT EXISTS bot_config (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `;
      // Seed the forum_chat_id key (empty = not configured)
      await tx`INSERT INTO bot_config (key, value) VALUES ('forum_chat_id', '') ON CONFLICT DO NOTHING`;
    },
  },
  {
    version: 14,
    name: "active_status_messages and pending_replies",
    up: async (tx) => {
      // Tracks live Telegram status messages so the bot can recover them after restart
      await tx`
        CREATE TABLE IF NOT EXISTS active_status_messages (
          key TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          thread_id INTEGER,
          message_id INTEGER NOT NULL,
          started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          project_name TEXT NOT NULL,
          session_id INTEGER
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_active_status_updated ON active_status_messages(updated_at)`;

      // Buffers outgoing replies so they survive temporary bot/Telegram downtime
      await tx`
        CREATE TABLE IF NOT EXISTS pending_replies (
          id SERIAL PRIMARY KEY,
          session_id INTEGER,
          chat_id TEXT NOT NULL,
          thread_id INTEGER,
          text TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          delivered_at TIMESTAMPTZ
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_pending_replies_undelivered ON pending_replies(created_at) WHERE delivered_at IS NULL`;
    },
  },
  {
    version: 15,
    name: "poll_sessions table",
    up: async (tx) => {
      await tx`
        CREATE TABLE IF NOT EXISTS poll_sessions (
          id SERIAL PRIMARY KEY,
          session_id INT NOT NULL REFERENCES sessions(id),
          chat_id TEXT NOT NULL,
          title TEXT,
          questions JSONB NOT NULL,
          telegram_poll_ids JSONB NOT NULL DEFAULT '[]',
          answers JSONB NOT NULL DEFAULT '{}',
          submit_message_id INT,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TIMESTAMPTZ DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_poll_sessions_chat ON poll_sessions(chat_id, status)`;
    },
  },
  {
    version: 16,
    name: "permission_requests tmux_target column",
    up: async (tx) => {
      // Nullable: only set for tmux-intercepted permissions (external MCP tools in terminal)
      await tx`ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS tmux_target TEXT`;
    },
  },
  {
    version: 17,
    name: "process_health table",
    up: async (tx) => {
      // Written by admin-daemon every 30 s; read by /monitor bot command.
      // name examples: "admin-daemon", "docker:helyx-bot-1", "docker:helyx-postgres-1"
      await tx`
        CREATE TABLE IF NOT EXISTS process_health (
          name       TEXT PRIMARY KEY,
          status     TEXT NOT NULL,
          detail     JSONB,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
    },
  },
  {
    version: 18,
    name: "pane snapshot for live status",
    up: async (tx) => {
      // Written by tmux-watchdog every 5 s; read by StatusManager to show live pane activity.
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pane_snapshot TEXT`;
      await tx`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pane_snapshot_at TIMESTAMPTZ`;
    },
  },
  {
    version: 19,
    name: "message_queue deduplication index",
    up: async (tx) => {
      // Prevents duplicate delivery when the bot restarts mid-poll (grammY re-delivers
      // unacknowledged Telegram updates, causing the same message to be inserted twice).
      // Excludes empty string and 'tool' (used for synthetic tool-command queue entries).
      await tx.unsafe(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_msgid_dedup
        ON message_queue(chat_id, message_id)
        WHERE message_id IS NOT NULL AND message_id != '' AND message_id != 'tool'
      `);
    },
  },
  {
    version: 20,
    name: "voice_status_messages table",
    up: async (tx) => {
      // Tracks in-flight voice download/transcription status messages.
      // Inserted when handleVoice starts; deleted when done.
      // On startup, recoverStaleVoiceStatusMessages edits orphans to a "bot restarted" notice.
      await tx`
        CREATE TABLE IF NOT EXISTS voice_status_messages (
          id          BIGSERIAL PRIMARY KEY,
          chat_id     TEXT NOT NULL,
          thread_id   INT,
          message_id  BIGINT NOT NULL,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
    },
  },
  {
    version: 21,
    name: "supervisor_incidents table",
    up: async (tx) => {
      // Audit log for all incidents detected and handled by the session supervisor.
      // supervisor.ts writes here; /monitor reads incident_count for display.
      await tx`
        CREATE TABLE IF NOT EXISTS supervisor_incidents (
          id               BIGSERIAL PRIMARY KEY,
          incident_type    TEXT NOT NULL,
          project          TEXT,
          session_id       BIGINT,
          detected_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
          resolved_at      TIMESTAMPTZ,
          action_taken     TEXT,
          result           TEXT,
          llm_explanation  TEXT
        )
      `;
      await tx.unsafe(`
        CREATE INDEX IF NOT EXISTS idx_supervisor_incidents_detected
        ON supervisor_incidents(detected_at DESC)
      `);
    },
  },
  {
    version: 22,
    name: "v1.32.1: parse-back JSONB columns corrupted by stripped ::jsonb cast",
    up: async (tx) => {
      // postgres.js v3 silently strips trailing `::jsonb` casts on parameter
      // placeholders, so writes via `${JSON.stringify(x)}::jsonb` bind the
      // value as TEXT — postgres then stores it as a JSONB **scalar string**
      // containing the stringified JSON, instead of parsing it as a JSONB
      // object. Eight call sites in v1.32.0 were affected (sessions.metadata,
      // sessions.cli_config, and admin_commands.payload across multiple
      // command emitters).
      //
      // Symptoms in DB pre-fix:
      //   jsonb_typeof(payload) = 'string'    -- wrong, should be 'object'
      //   payload::text = '"{\"foo\":\"bar\"}"'  -- doubly-quoted scalar
      //
      // Read paths were defended at the JS layer (`normalizeCLIConfig`,
      // `typeof === "string" ? JSON.parse : raw` in admin-daemon), so the
      // app didn't crash. But SQL-level filters using `payload->>'key'`
      // returned NULL on these rows, causing silent bugs:
      // `services/project-service.ts` idempotency check
      // `(payload->>'project_id')::int = ${id}` never matched, so duplicate
      // proj_start commands could pile up unnoticed.
      //
      // This migration is idempotent: re-running finds no rows whose
      // `jsonb_typeof` is still 'string' for these columns. The 1MB
      // upper bound prevents accidental processing of pathologically
      // bloated rows (none expected in v1.32.0 schema, but cheap defense).
      //
      // The three UPDATEs are written explicitly (not generated via a
      // loop with string interpolation) for two reasons:
      //   1. Avoid the `tx.unsafe()` + identifier-interpolation pattern
      //      — even with a constant table list it normalizes a footgun
      //      that future contributors may copy into untrusted contexts.
      //   2. The v1.32.0 `admin_commands` table (created in migration
      //      v5) does NOT have an `updated_at` column. A loop-driven
      //      version would either need a per-table flag (and the wrong
      //      flag value would silently hit a missing column) or assume
      //      a uniform schema across all three tables. Hardcoded SQL
      //      makes the schema-per-table contract obvious.
      await tx`
        UPDATE sessions
        SET metadata = (metadata#>>'{}')::jsonb
        WHERE jsonb_typeof(metadata) = 'string'
          AND length(metadata::text) BETWEEN 4 AND 1048576
          AND (metadata::text LIKE '"{%' OR metadata::text LIKE '"[%')
      `;
      await tx`
        UPDATE sessions
        SET cli_config = (cli_config#>>'{}')::jsonb
        WHERE jsonb_typeof(cli_config) = 'string'
          AND length(cli_config::text) BETWEEN 4 AND 1048576
          AND (cli_config::text LIKE '"{%' OR cli_config::text LIKE '"[%')
      `;
      await tx`
        UPDATE admin_commands
        SET payload = (payload#>>'{}')::jsonb
        WHERE jsonb_typeof(payload) = 'string'
          AND length(payload::text) BETWEEN 4 AND 1048576
          AND (payload::text LIKE '"{%' OR payload::text LIKE '"[%')
      `;
    },
  },
  {
    // Gap v23–v38: reserved for Skills Toolkit migrations that ship with an
    // external module and are inserted programmatically at runtime. These
    // version numbers must never be reused for ad-hoc schema changes here.
    // Skills Toolkit Phase A migration.
    // CREATE statements are IF NOT EXISTS and each migration has a `down`
    // block, so `git revert` of the PR drops the tables cleanly per
    // acceptance criteria.
    version: 39,
    name: "skills:skill_preprocess_log table",
    up: async (tx) => {
      await tx`
        CREATE TABLE IF NOT EXISTS skill_preprocess_log (
          id BIGSERIAL PRIMARY KEY,
          skill_name TEXT NOT NULL,
          started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          duration_ms INTEGER NOT NULL,
          shell_count INTEGER NOT NULL DEFAULT 0,
          errors_count INTEGER NOT NULL DEFAULT 0,
          first_error TEXT
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS skill_preprocess_log_started_at_idx ON skill_preprocess_log (started_at DESC)`;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS skill_preprocess_log`;
    },
  },
  {
    version: 40,
    name: "skills:agent_created_skills table",
    up: async (tx) => {
      await tx`
        CREATE TABLE IF NOT EXISTS agent_created_skills (
          id BIGSERIAL PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'proposed',
          source_session_id BIGINT,
          source_chat_id TEXT,
          tags TEXT[] DEFAULT ARRAY[]::TEXT[],
          related_skills TEXT[] DEFAULT ARRAY[]::TEXT[],
          use_count INTEGER NOT NULL DEFAULT 0,
          last_used_at TIMESTAMPTZ,
          pinned BOOLEAN NOT NULL DEFAULT false,
          proposed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          approved_at TIMESTAMPTZ,
          rejected_at TIMESTAMPTZ,
          archived_at TIMESTAMPTZ
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS agent_created_skills_name_idx ON agent_created_skills (name)`;
      await tx`CREATE INDEX IF NOT EXISTS agent_created_skills_status_last_used_idx ON agent_created_skills (status, last_used_at DESC)`;
      await tx`CREATE INDEX IF NOT EXISTS agent_created_skills_session_idx ON agent_created_skills (source_session_id)`;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS agent_created_skills`;
    },
  },
  {
    version: 41,
    name: "skills:aux_llm_invocations table",
    up: async (tx) => {
      await tx`
        CREATE TABLE IF NOT EXISTS aux_llm_invocations (
          id BIGSERIAL PRIMARY KEY,
          purpose TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          tokens_in INTEGER NOT NULL,
          tokens_out INTEGER NOT NULL,
          cost_usd NUMERIC(10, 6),
          duration_ms INTEGER NOT NULL,
          status TEXT NOT NULL,
          error_message TEXT,
          related_id BIGINT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS aux_llm_invocations_created_at_idx ON aux_llm_invocations (created_at DESC)`;
      await tx`CREATE INDEX IF NOT EXISTS aux_llm_invocations_purpose_idx ON aux_llm_invocations (purpose)`;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS aux_llm_invocations`;
    },
  },
  {
    version: 42,
    name: "skills:curator_runs table",
    up: async (tx) => {
      await tx`
        CREATE TABLE IF NOT EXISTS curator_runs (
          id BIGSERIAL PRIMARY KEY,
          started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          finished_at TIMESTAMPTZ,
          duration_ms INTEGER,
          status TEXT NOT NULL,
          skills_examined INTEGER NOT NULL DEFAULT 0,
          skills_pinned INTEGER NOT NULL DEFAULT 0,
          skills_archived INTEGER NOT NULL DEFAULT 0,
          skills_proposed_consolidate INTEGER NOT NULL DEFAULT 0,
          skills_proposed_patch INTEGER NOT NULL DEFAULT 0,
          aux_llm_cost_usd NUMERIC(10, 6),
          error_message TEXT,
          summary TEXT
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS curator_runs_started_at_idx ON curator_runs (started_at DESC)`;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS curator_runs`;
    },
  },
  {
    version: 43,
    name: "skills:curator_pending_actions table — human-approval queue (FR-B-6)",
    up: async (tx) => {
      // Phase B's risky actions (consolidate, patch) are queued here pending
      // user [Approve]/[Skip] in Telegram. Rows expire 24h after creation —
      // see `getPendingCuratorActions` in utils/curator.ts.
      await tx`
        CREATE TABLE IF NOT EXISTS curator_pending_actions (
          id BIGSERIAL PRIMARY KEY,
          run_id BIGINT NOT NULL REFERENCES curator_runs(id) ON DELETE CASCADE,
          skill_name TEXT NOT NULL,
          action TEXT NOT NULL,
          reason TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          telegram_chat_id TEXT,
          telegram_message_id BIGINT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          decided_at TIMESTAMPTZ
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS curator_pending_actions_status_idx ON curator_pending_actions (status, created_at DESC)`;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS curator_pending_actions`;
    },
  },
  {
    version: 44,
    name: "state matrix orchestration runs",
    up: async (tx) => {
      await tx`
        CREATE TABLE IF NOT EXISTS orchestration_runs (
          id BIGSERIAL PRIMARY KEY,
          session_id BIGINT,
          chat_id TEXT NOT NULL,
          thread_id INTEGER,
          project_path TEXT NOT NULL,
          artifact_type TEXT NOT NULL,
          matrix_hash TEXT NOT NULL,
          status TEXT NOT NULL,
          phase TEXT NOT NULL,
          attempt INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          completed_at TIMESTAMPTZ
        )
      `;
      await tx`
        CREATE INDEX IF NOT EXISTS orchestration_runs_active_idx
        ON orchestration_runs (session_id, chat_id, project_path, artifact_type, updated_at DESC)
        WHERE status IN ('validating', 'correcting', 'waiting_permission')
      `;
      await tx`
        CREATE TABLE IF NOT EXISTS matrix_violations (
          id BIGSERIAL PRIMARY KEY,
          run_id BIGINT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
          attempt INTEGER NOT NULL,
          code TEXT NOT NULL,
          message TEXT NOT NULL,
          severity TEXT NOT NULL,
          rule TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS matrix_violations_run_idx ON matrix_violations (run_id, attempt)`;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS matrix_violations`;
      await tx`DROP TABLE IF EXISTS orchestration_runs`;
    },
  },
  {
    version: 45,
    name: "message_queue forwarded_at column",
    up: async (tx) => {
      await tx`ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS forwarded_at TIMESTAMPTZ DEFAULT NULL`;
      await tx.unsafe(`
        CREATE INDEX IF NOT EXISTS idx_message_queue_forward_candidates
        ON message_queue (session_id, created_at)
        WHERE delivered = false AND forwarded_at IS NULL
      `);
    },
  },
  {
    version: 46,
    name: "providers table + per-project provider/model selection",
    up: async (tx) => {
      // Operator-registered Anthropic-compatible backends (GLM, Kimi, DeepSeek,
      // OpenRouter, …). auth_token is a secret and lives only here and in the
      // host process env at launch — never in admin_commands payloads, tmux
      // command arguments, or logs.
      await tx`
        CREATE TABLE IF NOT EXISTS providers (
          id          SERIAL PRIMARY KEY,
          name        TEXT NOT NULL UNIQUE,
          base_url    TEXT NOT NULL,
          auth_token  TEXT NOT NULL,
          auth_scheme TEXT NOT NULL DEFAULT 'bearer',
          models      JSONB NOT NULL DEFAULT '[]'::jsonb,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;

      // provider_id NULL means the default Anthropic endpoint with the helyx
      // key — the pre-existing behaviour, so untouched projects keep working.
      // ON DELETE SET NULL: removing a provider falls those projects back to
      // the default rather than orphaning or deleting them.
      await tx`
        ALTER TABLE projects ADD COLUMN IF NOT EXISTS provider_id INT
          REFERENCES providers(id) ON DELETE SET NULL
      `;
      // NULL model = whatever the provider (or Claude) defaults to. May be set
      // with provider_id still NULL, to switch Anthropic model tiers.
      await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS model TEXT`;
    },
  },
  {
    version: 47,
    name: "question_requests — Claude's own questions, answered from Telegram",
    up: async (tx) => {
      // AskUserQuestion draws its own selector in the terminal and is not a
      // permission request, so nothing carried it to Telegram. A session sat
      // blocked for 21 minutes on a question nobody could see.
      //
      // One row per tool call, not per question: the tool is answered as a
      // whole, and answers are kept as an array indexed by question.
      await tx`
        CREATE TABLE IF NOT EXISTS question_requests (
          id           TEXT PRIMARY KEY,
          session_id   BIGINT,
          chat_id      TEXT NOT NULL,
          project_path TEXT,
          questions    JSONB NOT NULL,
          answers      JSONB NOT NULL DEFAULT '[]'::jsonb,
          message_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
          answered_at  TIMESTAMPTZ,
          -- Set when the hook stops waiting. A tap after this must be refused:
          -- the waiter is gone, Claude is back at its terminal selector, and
          -- telling the operator "sending" would be a lie.
          expired_at   TIMESTAMPTZ,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      // The supervisor reads this to tell "waiting for the operator" from
      // "hung", which is the false alarm that made the outage visible.
      await tx`
        CREATE INDEX IF NOT EXISTS idx_question_requests_open
          ON question_requests(session_id) WHERE answered_at IS NULL AND expired_at IS NULL
      `;
    },
  },
  {
    version: 48,
    name: "question_requests.awaiting_question — which question wants typed words",
    up: async (tx) => {
      // Only questions with ready-made options reached Telegram; anything else
      // was declined whole and asked in the terminal, where the operator cannot
      // see it. A question worth asking is often one where none of the offered
      // options is right, so the ones that stayed behind were the ones that
      // mattered.
      //
      // One at a time per request: the operator types one message, and a second
      // press replaces the first rather than queueing behind it.
      await tx`ALTER TABLE question_requests ADD COLUMN IF NOT EXISTS awaiting_question INT`;
    },
  },
  {
    version: 49,
    name: "message_queue.reply_context — the message the operator was pointing at",
    up: async (tx) => {
      // A column of its own rather than a key inside `attachments`: that column
      // is already two different shapes — an array of files from the media
      // handlers, an object from the voice flag — and a third meaning wedged in
      // beside them would have to be read differently depending on which one
      // arrived. A reply is orthogonal to what the message carries; a photo can
      // be a reply and so can a voice note.
      await tx`ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS reply_context JSONB`;
    },
  },
  {
    version: 50,
    name: "permission_requests.rendered_body — what the answer keeps",
    up: async (tx) => {
      // Answering a permission request replaces its header and keeps the rest.
      // The rest used to be recovered from `ctx.callbackQuery.message.text`,
      // which is the message stripped of every entity, and sent back with no
      // parse_mode — so a fenced change survived the question and not the
      // answer. Storing the body as it was rendered makes the edit a
      // concatenation, and lets it carry HTML.
      //
      // Nullable on purpose: requests already pending when this ships have no
      // body stored, and the tap handler falls back to the old behaviour for
      // them rather than failing on a column that could not have been filled.
      await tx`ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS rendered_body TEXT`;
    },
  },
  {
    version: 51,
    name: "action_approval_grants + autonomous_actions — A2 approval bound to an action",
    up: async (tx) => {
      // The bot (in its container) issues grants when the operator taps a
      // restart confirmation; the admin daemon (on the host) re-derives the
      // fingerprint and spends them. Neither process shares a filesystem with
      // the other — only Postgres does — so the grant lives here rather than
      // in a file next to `utils/restart-lease.ts`, which the two DO share
      // (both run on the host). See docs/requirements/keryx-adoption-2026-08-12/
      // schemas/action-approval-grant.schema.json for the contract this table
      // backs; `pending_command`/`pending_payload` are NOT part of that
      // contract — they are how the bot remembers what an unconfirmed grant
      // was for, and are stripped before a row is shown as a grant anywhere.
      await tx`
        CREATE TABLE IF NOT EXISTS action_approval_grants (
          grant_id            TEXT PRIMARY KEY,
          kind                TEXT NOT NULL CHECK (kind IN ('operator', 'standing')),
          half                TEXT NOT NULL CHECK (half IN ('container', 'sessions', 'both')),
          scope               TEXT NOT NULL,
          downtime            TEXT NOT NULL CHECK (downtime IN ('none', 'brief', 'full')),
          request_id          TEXT,
          issued_at           TIMESTAMPTZ NOT NULL,
          expires_at          TIMESTAMPTZ,
          consumed_at         TIMESTAMPTZ,
          issued_by_user_id   BIGINT,
          issued_by_actor     TEXT,
          issued_by_authorized_by BIGINT,
          stated_to           TEXT,
          pending_command     TEXT,
          pending_payload     JSONB NOT NULL DEFAULT '{}',
          created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_action_approval_grants_lookup ON action_approval_grants(grant_id)`;
      // One standing grant per actor+fingerprint — re-authorizing the same
      // scope replaces it rather than accumulating duplicates a query would
      // then have to pick among.
      await tx`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_approval_grants_standing
        ON action_approval_grants(issued_by_actor, half, scope, downtime)
        WHERE kind = 'standing'
      `;

      // A standing grant is not consumed by use (P-2.3a), so "what did it
      // authorize, and when" lives in its own append-only log rather than on
      // the grant row — the morning read is "what restarted itself and on
      // whose authority", not "is the grant still good".
      await tx`
        CREATE TABLE IF NOT EXISTS autonomous_actions (
          id             BIGSERIAL PRIMARY KEY,
          grant_id       TEXT NOT NULL REFERENCES action_approval_grants(grant_id),
          actor          TEXT NOT NULL,
          authorized_by  BIGINT NOT NULL,
          half           TEXT NOT NULL,
          scope          TEXT NOT NULL,
          downtime       TEXT NOT NULL,
          acted_at       TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_autonomous_actions_actor ON autonomous_actions(actor, acted_at DESC)`;
    },
  },
  {
    version: 52,
    name: "telegram_rate_budget — shared token bucket across concurrent channel.ts subprocesses",
    up: async (tx) => {
      // ~10 project channel.ts subprocesses all send to the same Telegram bot
      // token/chat_id — the rate limit is per-chat, not per-topic (flow 064
      // description.md). `tokens` is leased in small batches by
      // `utils/telegram-rate-budget.ts` rather than acquired per send, so this
      // table sees on the order of one query every ~5s per active subprocess,
      // not one per outbound Telegram call.
      await tx`
        CREATE TABLE IF NOT EXISTS telegram_rate_budget (
          bucket     TEXT PRIMARY KEY,
          tokens     NUMERIC NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // The limit is per-chat and there is currently exactly one chat in
      // play — one global row, seeded at capacity so the first lease after a
      // fresh deploy is not throttled by an empty bucket.
      await tx`
        INSERT INTO telegram_rate_budget (bucket, tokens, updated_at)
        VALUES ('global', 20, now())
        ON CONFLICT (bucket) DO NOTHING
      `;
    },
  },
  {
    version: 53,
    name: "telegram_rate_budget — split into priority/background lanes",
    up: async (tx) => {
      // Single shared bucket meant every outbound send competed equally for
      // it — including a typing tick or a status edit, neither of which the
      // operator reads (CLAUDE.md: "the reply tool is the ONLY thing that
      // reaches them"). Under sustained multi-session load that cosmetic
      // traffic starved the one channel that matters: keryx's real answers
      // were delayed 15-30 minutes on 2026-08-31, sitting in pending_replies
      // until an unrelated bot restart happened to flush them.
      //
      // 'global' stays as a stale, unused row rather than being deleted —
      // deleting a bucket a concurrently-running old process might still be
      // mid-lease against would resurrect it via its own ON CONFLICT DO
      // NOTHING insert; an unread row costs nothing.
      await tx`
        INSERT INTO telegram_rate_budget (bucket, tokens, updated_at)
        VALUES
          ('global_priority', 14, now()),
          ('global_background', 6, now())
        ON CONFLICT (bucket) DO NOTHING
      `;
    },
  },
  {
    version: 54,
    name: "pending_replies.status — pending/sending/delivered/failed/partial state machine (flow 065 P0-B)",
    up: async (tx) => {
      // `delivered_at` can only say "delivered" or "not yet" — there is no way
      // to represent "currently being sent" (a crash mid-flight reads exactly
      // like a row nothing has touched) or "some chunks got through, some
      // didn't" (a partially-delivered multi-chunk reply also reads as fully
      // pending). See docs/report/helyx-telegram-delivery-incident/2026-09-02-
      // report.md section 9 and flow 065 AC5/AC7.
      await tx`ALTER TABLE pending_replies ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending'`;
      // No `ADD CONSTRAINT IF NOT EXISTS` in Postgres for CHECK constraints —
      // guarded by hand so this `up` stays safe to replay against a database
      // where the column already landed (e.g. `runMigrations` picking up a
      // deploy that only got partway through recording `schema_versions`).
      await tx.unsafe(`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'pending_replies_status_check'
          ) THEN
            ALTER TABLE pending_replies
            ADD CONSTRAINT pending_replies_status_check
            CHECK (status IN ('pending', 'sending', 'delivered', 'failed', 'partial'));
          END IF;
        END $$;
      `);
      // Backfill: rows already marked delivered_at keep meaning "delivered"
      // under the new column too.
      await tx`
        UPDATE pending_replies SET status = 'delivered'
        WHERE delivered_at IS NOT NULL AND status = 'pending'
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_pending_replies_status ON pending_replies(status)`;
    },
    down: async (tx) => {
      await tx`ALTER TABLE pending_replies DROP CONSTRAINT IF EXISTS pending_replies_status_check`;
      await tx`ALTER TABLE pending_replies DROP COLUMN IF EXISTS status`;
    },
  },
  {
    version: 55,
    name: "message_queue.claimed_at — dequeue no longer marks delivered before mcp.notification succeeds (flow 065 P0-C / AC8)",
    up: async (tx) => {
      // `channel/poller.ts`'s dequeue statement used to set `delivered = true`
      // in the very same UPDATE that claimed the row for delivery — before
      // `mcp.notification` (the write that actually hands the message to
      // Claude) was even attempted. A fast rejection of that notification was
      // only logged, never reverted, so the row stayed `delivered = true`
      // forever even though delivery had just failed. See
      // docs/report/helyx-telegram-delivery-incident/2026-09-02-report.md
      // section 10.1 and flow 065 AC8.
      //
      // `claimed_at` is the smaller, schema-consistent fix: the dequeue
      // statement now sets `claimed_at = now()` (and filters on
      // `claimed_at IS NULL`) instead of `delivered = true`, so a row is
      // "claimed" without being "delivered". `delivered` is set `true` only
      // once `mcp.notification` actually resolves; a fast reject or a
      // deadline-settled reject both reset `delivered = false, claimed_at =
      // NULL` so the row is retryable. This does not add owner-lease/
      // re-claim-expiry machinery for a crash between claim and settle — that
      // richer model is out of scope for this task (see flow 065
      // description.md's Out of Scope section); a row stuck at
      // claimed_at IS NOT NULL / delivered = false after a process crash is a
      // known, documented gap, not a regression this migration introduces.
      await tx`ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`;
    },
    down: async (tx) => {
      await tx`ALTER TABLE message_queue DROP COLUMN IF EXISTS claimed_at`;
    },
  },
  {
    version: 56,
    name: "session autostart — projects.autostart, session_state_events, host_state (flow 067)",
    up: async (tx) => {
      // Every path that starts the session half started every project, because
      // `loadProjects` in cli.ts asks for the whole table and nothing narrows
      // it. These three pieces of schema are what lets a start be narrowed:
      //
      //   projects.autostart    — which projects a COLD boot may bring up
      //   host_state            — the boot id, and the snapshot of what was
      //                           live when the last teardown began
      //   session_state_events  — the durable record of status changes, which
      //                           until now existed only as a mutable column
      //                           on `sessions` that `tmuxStop` wiped wholesale
      //
      // The first two answer different questions and neither substitutes for
      // the other: a cold boot must ignore whatever ran before the host went
      // down, and a restart must ignore the autostart flag. See flow 067.
      await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS autostart BOOLEAN NOT NULL DEFAULT false`;
      // Seeded only while no project carries the flag at all — i.e. the first
      // time this runs. An operator who later turns helyx off, or turns a
      // second project on, keeps that decision across every replay of this
      // migration; an unconditional UPDATE would quietly undo it.
      await tx`
        UPDATE projects SET autostart = true
        WHERE name = 'helyx'
          AND NOT EXISTS (SELECT 1 FROM projects WHERE autostart)
      `;

      await tx`
        CREATE TABLE IF NOT EXISTS host_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;

      await tx`
        CREATE TABLE IF NOT EXISTS session_state_events (
          id BIGSERIAL PRIMARY KEY,
          session_id INTEGER,
          project TEXT,
          from_status TEXT,
          to_status TEXT NOT NULL,
          reason TEXT,
          actor TEXT,
          at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // The two questions asked of this table are "what happened to this
      // session" and "what happened recently", and neither is answerable by a
      // sequential scan once it has months of rows in it.
      await tx`CREATE INDEX IF NOT EXISTS idx_session_state_events_session ON session_state_events(session_id, at DESC)`;
      await tx`CREATE INDEX IF NOT EXISTS idx_session_state_events_at ON session_state_events(at DESC)`;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS session_state_events`;
      await tx`DROP TABLE IF EXISTS host_state`;
      await tx`ALTER TABLE projects DROP COLUMN IF EXISTS autostart`;
    },
  },
  {
    version: 57,
    name: "providers.streams — the response guard's tmux-silence heuristic assumes every backend streams",
    up: async (tx) => {
      // MiniMax (and presumably other third-party backends) answer in one
      // block with no incremental output, so tmux sits silent for the whole
      // turn — sometimes 20-30 minutes. The response guard in channel/status.ts
      // reads that silence as a hung session and escalates to a "stuck" alert
      // that deletes the status and requeues an answer that was never lost.
      // Defaulting true keeps every existing provider (all genuinely
      // streaming today) on the current, tighter guard behaviour.
      await tx`ALTER TABLE providers ADD COLUMN IF NOT EXISTS streams BOOLEAN NOT NULL DEFAULT true`;
    },
    down: async (tx) => {
      await tx`ALTER TABLE providers DROP COLUMN IF EXISTS streams`;
    },
  },
  {
    version: 58,
    name: "permission_requests.always_pattern — what Always will remember",
    up: async (tx) => {
      // Only the channel sees the command itself; the buttons are handled in
      // the bot and the Mini App. NULL means the request can be allowed once
      // but not remembered.
      await tx`ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS always_pattern TEXT`;
    },
    down: async (tx) => {
      await tx`ALTER TABLE permission_requests DROP COLUMN IF EXISTS always_pattern`;
    },
  },
  {
    version: 59,
    name: "review_cards + projects.auto_review — scheduled review per project, findings in Telegram",
    up: async (tx) => {
      // NULL means "never set": off for every project except the helyx checkout
      // itself, which was reviewed before this column existed.
      await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS auto_review BOOLEAN`;
      await tx`
        CREATE TABLE IF NOT EXISTS review_cards (
          id           SERIAL PRIMARY KEY,
          project_id   INTEGER REFERENCES projects(id) ON DELETE CASCADE,
          project_name TEXT NOT NULL,
          branch       TEXT NOT NULL,
          head         TEXT NOT NULL,
          reports      JSONB NOT NULL,
          findings     JSONB NOT NULL,
          status       TEXT NOT NULL DEFAULT 'open'
                       CHECK (status IN ('open', 'fixing', 'skipped', 'superseded')),
          chat_id      TEXT,
          message_id   INTEGER,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          decided_at   TIMESTAMPTZ
        )
      `;
      await tx`CREATE INDEX IF NOT EXISTS idx_review_cards_branch ON review_cards(project_id, branch, status)`;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS review_cards`;
      await tx`ALTER TABLE projects DROP COLUMN IF EXISTS auto_review`;
    },
  },
  {
    version: 60,
    name: "message_queue.seen_at / answered_at — proof that Claude got a message, and when it was answered",
    up: async (tx) => {
      // `delivered` only means the notification was written to a pipe. `seen_at`
      // is Claude Code's own transcript entry for the message, `answered_at` the
      // first reply after it. NULL means "not confirmed", never "lost".
      await tx`ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ`;
      await tx`ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS answered_at TIMESTAMPTZ`;
      // A row that goes back on the queue starts over. In a trigger because five
      // places re-queue rows, and one that forgot would hide the next loss
      // behind the previous delivery's mark.
      await tx.unsafe(`
        CREATE OR REPLACE FUNCTION reset_message_queue_proof() RETURNS trigger AS $$
        BEGIN
          NEW.seen_at := NULL;
          NEW.answered_at := NULL;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        DROP TRIGGER IF EXISTS message_queue_reset_proof ON message_queue;
        CREATE TRIGGER message_queue_reset_proof
          BEFORE UPDATE OF delivered ON message_queue
          FOR EACH ROW WHEN (NEW.delivered = false)
          EXECUTE FUNCTION reset_message_queue_proof();
      `);
    },
    down: async (tx) => {
      await tx`DROP TRIGGER IF EXISTS message_queue_reset_proof ON message_queue`;
      await tx`DROP FUNCTION IF EXISTS reset_message_queue_proof()`;
      await tx`ALTER TABLE message_queue DROP COLUMN IF EXISTS answered_at`;
      await tx`ALTER TABLE message_queue DROP COLUMN IF EXISTS seen_at`;
    },
  },
  {
    version: 61,
    name: "permission_requests.always_pattern again — for a database where 58 was something else",
    up: async (tx) => {
      // An unmerged branch also numbered its migration 58, and at least one
      // installation ran it. Only the highest version is compared, so that
      // database never gets this file's 58, and Always would allow once without
      // remembering. A no-op everywhere else.
      await tx`ALTER TABLE permission_requests ADD COLUMN IF NOT EXISTS always_pattern TEXT`;
    },
    down: async () => {
      // The column belongs to 58.
    },
  },
  {
    version: 62,
    name: "cleanup_requests — folders the daily cleanup asks about before deleting",
    up: async (tx) => {
      // The bot and the host daemon meet here: the daemon asks, the bot records
      // the tap, the daemon deletes. `seen_at` is when the folder was checked, so
      // that anything changed since then cancels an approval.
      await tx`
        CREATE TABLE IF NOT EXISTS cleanup_requests (
          id SERIAL PRIMARY KEY,
          kind TEXT NOT NULL,
          project TEXT NOT NULL,
          repo TEXT NOT NULL,
          path TEXT NOT NULL,
          reasons TEXT NOT NULL,
          head TEXT NOT NULL DEFAULT '',
          size_kb BIGINT NOT NULL DEFAULT 0,
          seen_at TIMESTAMPTZ NOT NULL,
          status TEXT NOT NULL DEFAULT 'open'
            CHECK (status IN ('open', 'approved', 'removed', 'kept', 'changed', 'failed', 'gone')),
          chat_id TEXT,
          message_id BIGINT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          decided_at TIMESTAMPTZ
        )
      `;
      await tx`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cleanup_requests_pending
          ON cleanup_requests(path) WHERE status IN ('open', 'approved')
      `;
    },
    down: async (tx) => {
      await tx`DROP TABLE IF EXISTS cleanup_requests`;
    },
  },
];

// --- Public API ---

/**
 * Validate the migrations registry. Catches mistakes that would otherwise
 * cause confusing runtime behavior: duplicate version numbers (only one
 * gets recorded in schema_versions, the other never runs), non-monotonic
 * ordering (a v22 placed after v25 still runs in array order, but the
 * version-comparison logic in `pending = filter(version > current)`
 * relies on max-version semantics — a v22 added back to the bottom of
 * the array would be skipped on any DB whose schema_versions already has
 * a higher version applied).
 *
 * Throws on the first violation rather than logging — migrations are
 * critical-path on startup; failing loud beats failing quietly.
 *
 * Cheap: O(N) scan over a 30-element array, runs once per process start.
 */
// Exported for unit tests so the synthetic-bad-input cases call the real
// implementation rather than a re-implementation that can drift from it.
// Default-arg form preserves the production call site `validateMigrationRegistry()`.
export function validateMigrationRegistry(input: ReadonlyArray<{ version: number }> = migrations): void {
  const versions = input.map((m) => m.version);
  // Sanity FIRST: integer + positive. The dedup and monotonicity checks
  // below assume integer inputs (Set.has uses SameValueZero, which is
  // fine for NaN, but the `<=` comparison in the monotonicity loop
  // silently mis-orders fractional / non-finite values). Catching
  // type validity up front means later checks only see well-formed input.
  for (const v of versions) {
    if (!Number.isInteger(v) || v < 1) {
      throw new Error(`[db] invalid migration version: v${v}. Must be a positive integer.`);
    }
  }
  // Duplicate detection
  const seen = new Set<number>();
  for (const v of versions) {
    if (seen.has(v)) {
      throw new Error(`[db] duplicate migration version: v${v}. Each migration must use a unique version number.`);
    }
    seen.add(v);
  }
  // Monotonic ordering — strict ascending in array
  for (let i = 1; i < versions.length; i++) {
    if (versions[i]! <= versions[i - 1]!) {
      throw new Error(
        `[db] non-monotonic migration order at index ${i}: v${versions[i]} follows v${versions[i - 1]}. ` +
          `Migrations must be ordered strictly ascending by version.`,
      );
    }
  }
}

/** What a migration run did, for a caller that wants to assert on it. */
export interface MigrationRun {
  from: number;
  to: number;
  applied: string[];
}

/**
 * Bring `db` up to the latest schema version.
 *
 * Takes the connection so a test can migrate a database of its own without
 * spawning a process, and returns what it did rather than only logging it —
 * "applied nothing" and "applied everything" are the two answers worth
 * asserting, and a log line is not an assertion.
 */
export async function runMigrations(db: postgres.Sql = sql): Promise<MigrationRun> {
  validateMigrationRegistry();
  await ensureVersionTable(db);
  const current = await getCurrentVersion(db);

  const pending = migrations.filter((m) => m.version > current);
  if (pending.length === 0) {
    console.log(`[db] schema up to date (v${current})`);
    return { from: current, to: current, applied: [] };
  }

  console.log(`[db] applying ${pending.length} migration(s) from v${current} to v${pending[pending.length - 1]!.version}...`);
  const applied: string[] = [];
  for (const m of pending) {
    await applyMigration(m, db);
    applied.push(m.name);
  }
  console.log("[db] migrations complete");
  return { from: current, to: pending[pending.length - 1]!.version, applied };
}

export async function migrate() {
  await runMigrations(sql);
}

/** The registry itself, for tests that assert on its shape rather than its effect. */
export const MIGRATIONS: ReadonlyArray<{ version: number; name: string }> = migrations;

// Run migrations directly if this file is executed
if (import.meta.main) {
  await migrate();
  await sql.end();
  console.log("[db] done");
}
