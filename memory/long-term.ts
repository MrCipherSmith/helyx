import Anthropic from "@anthropic-ai/sdk";
import { sql } from "./db.ts";
import { embedSafe } from "./embeddings.ts";
import { CONFIG } from "../config.ts";
import { askSummarizeApi } from "../claude/summarize-api.ts";

let _indexingCount = 0;
export function isIndexing(): boolean { return _indexingCount > 0; }

export interface Memory {
  id?: number;
  source: "telegram" | "cli" | "api";
  sessionId?: number | null;
  projectPath?: string | null;
  chatId?: string | null;
  /**
   * `transcript` is the raw record of what a fold dropped, stored unsummarised.
   *
   * Every other type here is prose a model wrote. This one is the transcript
   * itself — the span between two uuids that left the session's head and stayed
   * on disk — and it is stored raw on purpose: a summary of what was lost is a
   * second, lossier artefact, and the choice of whether to make one can be made
   * later, while the span itself cannot be recovered later. See
   * `channel/status.ts`'s fold capture and flow 059's plan.
   *
   * It is also the only type that can be megabytes, which is why
   * `MEMORY_TTL_TRANSCRIPT_DAYS` exists and is the shortest of the five.
   */
  type: "fact" | "summary" | "decision" | "note" | "project_context" | "transcript";
  content: string;
  tags?: string[];
  createdAt?: Date;
  updatedAt?: Date;
  archivedAt?: Date;
  distance?: number;
}

/**
 * How much of a memory is offered to the embedding model.
 *
 * The row is stored whole; only what gets vectorised is bounded. A fold's
 * dropped span can be 2 MB, and an embedding call that large exceeds the
 * model's own context and fails — `embedSafe` then returns null, the row is
 * stored with a NULL embedding, and a memory that similarity search can never
 * reach is not a memory. Raised in review.
 *
 * The head of the content is the right part to keep: `captureFold` puts its
 * header there, and a summary's first paragraph says what it is about.
 */
const EMBED_INPUT_LIMIT_CHARS = 8_000;

export async function remember(memory: Memory): Promise<Memory> {
  _indexingCount++;
  const embedInput = memory.content.length > EMBED_INPUT_LIMIT_CHARS
    ? memory.content.slice(0, EMBED_INPUT_LIMIT_CHARS)
    : memory.content;
  const embedding = await embedSafe(embedInput).finally(() => { _indexingCount--; });
  const embeddingFrag = embedding
    ? sql`${`[${embedding.join(",")}]`}::vector`
    : sql`NULL`;

  const [row] = await sql`
    INSERT INTO memories (source, session_id, project_path, chat_id, type, content, tags, embedding)
    VALUES (
      ${memory.source},
      ${memory.sessionId ?? null},
      ${memory.projectPath ?? null},
      ${memory.chatId ?? null},
      ${memory.type},
      ${memory.content},
      ${memory.tags ?? []},
      ${embeddingFrag}
    )
    RETURNING id, created_at, updated_at
  `;

  return { ...memory, id: row.id, createdAt: row.created_at, updatedAt: row.updated_at };
}

/**
 * Why a `transcript` memory is excluded unless it is asked for by name.
 *
 * A fold's dropped span is up to 2 MB of raw transcript, and `recall`'s callers
 * interpolate `content` whole: `claude/prompt.ts` puts it in the bot's system
 * prompt, `mcp/tools.ts` returns it as a tool result. One such row recalled into
 * a system prompt would spend the bot's own context on a record of another
 * session having run out of context — the failure this flow exists to prevent,
 * caused by the flow.
 *
 * `list_memories` already truncates to 100 characters, which is the same hazard
 * recognised at one site and missed at the other two. So the archive is opt-in:
 * a caller that wants transcripts passes `type: "transcript"` and is thereby
 * saying it can handle their size. Raised in review.
 */
export async function recall(
  query: string,
  options: {
    limit?: number;
    sessionId?: number | null;
    projectPath?: string | null;
    type?: string;
    tags?: string[];
  } = {},
): Promise<Memory[]> {
  const { limit = 5, projectPath, sessionId, type, tags } = options;
  const queryEmbedding = await embedSafe(query);

  // Prefer project_path filter; fall back to sessionId for backwards compat
  const rows = queryEmbedding
    ? await sql`
        SELECT
          id, source, session_id, project_path, chat_id, type, content, tags,
          created_at, updated_at,
          embedding <=> ${`[${queryEmbedding.join(",")}]`}::vector AS distance
        FROM memories
        WHERE 1=1
          AND archived_at IS NULL
          ${projectPath ? sql`AND (project_path = ${projectPath} OR project_path IS NULL)` : sessionId !== undefined ? sql`AND (session_id = ${sessionId} OR session_id IS NULL)` : sql``}
          ${type ? sql`AND type = ${type}` : sql`AND type <> 'transcript'`}
          ${tags && tags.length > 0 ? sql`AND tags && ${tags}` : sql``}
        ORDER BY embedding <=> ${`[${queryEmbedding.join(",")}]`}::vector
        LIMIT ${limit}
      `
    : await sql`
        SELECT
          id, source, session_id, project_path, chat_id, type, content, tags,
          created_at, updated_at,
          NULL AS distance
        FROM memories
        WHERE 1=1
          AND archived_at IS NULL
          ${projectPath ? sql`AND (project_path = ${projectPath} OR project_path IS NULL)` : sessionId !== undefined ? sql`AND (session_id = ${sessionId} OR session_id IS NULL)` : sql``}
          ${type ? sql`AND type = ${type}` : sql`AND type <> 'transcript'`}
          ${tags && tags.length > 0 ? sql`AND tags && ${tags}` : sql``}
        ORDER BY created_at DESC
        LIMIT ${limit}
      `;

  return rows.map((r) => ({
    id: r.id,
    source: r.source,
    sessionId: r.session_id,
    projectPath: r.project_path,
    chatId: r.chat_id,
    type: r.type,
    content: r.content,
    tags: r.tags,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
    distance: r.distance ?? undefined,
  }));
}

// --- Smart Memory Reconciliation ---

export interface ReconcileResult {
  action: "added" | "updated" | "noop";
  id: number;
  content: string;
  replacedId?: number;
}

type ReconcileDecision =
  | { action: "ADD" }
  | { action: "UPDATE"; id: number; content: string }
  | { action: "DELETE"; id: number }
  | { action: "NOOP"; id: number };

function parseReconcileDecision(raw: string, similarIds: number[]): ReconcileDecision {
  const s = raw.trim();
  if (s === "ADD") return { action: "ADD" };
  if (s === "NOOP") return { action: "NOOP", id: similarIds[0] ?? -1 };

  const updateMatch = s.match(/^UPDATE id=(\d+) content="(.+)"$/s);
  if (updateMatch) return { action: "UPDATE", id: Number(updateMatch[1]), content: updateMatch[2] };

  const deleteMatch = s.match(/^DELETE id=(\d+)$/);
  if (deleteMatch) return { action: "DELETE", id: Number(deleteMatch[1]) };

  throw new Error(`unparseable decision: "${s.slice(0, 100)}"`);
}

/**
 * Ask whichever remote model is configured, or null when there is none to ask.
 *
 * This used to call Anthropic directly, so without an Anthropic key every
 * similar memory logged an error and was saved as a duplicate. The local
 * fallback model is left out on purpose: the answer can delete or overwrite a
 * memory, and a duplicate is cheaper than a wrong deletion.
 */
async function askReconcileModel(prompt: string): Promise<string | null> {
  if (CONFIG.ANTHROPIC_API_KEY) {
    const anthropic = new Anthropic({ apiKey: CONFIG.ANTHROPIC_API_KEY });
    const response = await anthropic.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 100,
      temperature: 0,
      messages: [{ role: "user", content: prompt }],
    });
    return response.content[0].type === "text" ? response.content[0].text : "";
  }

  const system = "You manage a memory store. Reply with exactly one decision line.";
  const api = await askSummarizeApi(system, prompt, { operation: "reconcile", maxTokens: 1000 });
  if (api.kind === "ok") return api.text;
  if (api.kind === "withheld") return null;

  if (!CONFIG.GOOGLE_AI_API_KEY && !CONFIG.OPENROUTER_API_KEY) return null;
  // Imported here because client.ts prints on import, and the channel
  // subprocess, whose stdout is its MCP transport, imports this file.
  const { generateResponse } = await import("../claude/client.ts");
  return generateResponse([{ role: "user", content: prompt }], system, { operation: "reconcile" });
}

/** Null when no model could be asked: the memory is then saved as it is. */
async function reconcileWithExisting(newContent: string, similar: Memory[]): Promise<ReconcileDecision | null> {
  const memoriesList = similar.map((m) => `[id=${m.id}] ${m.content}`).join("\n");

  const raw = await askReconcileModel(`You are a memory manager. Decide how to integrate new information with existing memories.

Existing memories:
${memoriesList}

New information: "${newContent}"

Rules:
- ADD: new info is distinct from all existing memories
- UPDATE id=X content="merged text": new info updates or extends memory X
- DELETE id=X: memory X is contradicted; new info replaces it (caller will then ADD)
- NOOP: new info is already captured in existing memories

Reply with exactly one line. No explanation.
Examples: ADD | UPDATE id=2 content="project uses PostgreSQL 16" | DELETE id=2 | NOOP`);
  if (raw === null) return null;
  return parseReconcileDecision(raw, similar.map((m) => m.id!));
}

/**
 * Remember with LLM-based deduplication and update logic.
 * Searches for similar existing memories first; if found, asks Claude to decide
 * ADD / UPDATE / DELETE / NOOP instead of always inserting.
 */
export async function rememberSmart(memory: Memory): Promise<ReconcileResult> {
  // Step 1: embed
  const embedding = await embedSafe(memory.content);
  if (!embedding) {
    console.log("[memory] ollama unavailable, skipping reconciliation");
    const saved = await remember(memory);
    return { action: "added", id: saved.id!, content: saved.content };
  }

  // Step 2: search similar (same type + scope)
  const embeddingStr = `[${embedding.join(",")}]`;
  const rows = await sql`
    SELECT id, content, embedding <=> ${embeddingStr}::vector AS distance
    FROM memories
    WHERE type = ${memory.type}
      ${memory.projectPath ? sql`AND project_path = ${memory.projectPath}` : memory.chatId ? sql`AND chat_id = ${memory.chatId}` : sql``}
    ORDER BY embedding <=> ${embeddingStr}::vector
    LIMIT ${CONFIG.MEMORY_RECONCILE_TOP_K}
  `;

  // Step 3: threshold check — skip LLM if nothing is close enough
  if (rows.length === 0 || Number(rows[0].distance) > CONFIG.MEMORY_SIMILARITY_THRESHOLD) {
    const saved = await remember(memory);
    return { action: "added", id: saved.id!, content: saved.content };
  }

  // BIGSERIAL arrives as a string, and the decision carries a number: unconverted,
  // no id ever matched and every UPDATE was saved as a duplicate.
  const similar: Memory[] = rows.map((r) => ({ id: Number(r.id), content: r.content, source: "api", type: memory.type }));

  // Step 4: LLM decision
  let decision: ReconcileDecision | null;
  try {
    decision = await reconcileWithExisting(memory.content, similar);
  } catch (err) {
    console.log(`[memory] reconcile failed: ${(err as Error).message}, falling back to remember()`);
    const saved = await remember(memory);
    return { action: "added", id: saved.id!, content: saved.content };
  }

  if (!decision) {
    const saved = await remember(memory);
    return { action: "added", id: saved.id!, content: saved.content };
  }

  // Step 5: execute
  switch (decision.action) {
    case "ADD": {
      const saved = await remember(memory);
      console.log(`[memory] reconcile: added #${saved.id}`);
      return { action: "added", id: saved.id!, content: saved.content };
    }

    case "UPDATE": {
      if (!similar.some((m) => m.id === decision.id)) {
        console.log(`[memory] reconcile: UPDATE for unknown id ${decision.id}, falling back to ADD`);
        const saved = await remember(memory);
        return { action: "added", id: saved.id!, content: saved.content };
      }
      const newEmb = await embedSafe(decision.content);
      const newEmbFrag = newEmb
        ? sql`${`[${newEmb.join(",")}]`}::vector`
        : sql`NULL`;
      await sql`
        UPDATE memories
        SET content = ${decision.content},
            embedding = ${newEmbFrag},
            updated_at = now()
        WHERE id = ${decision.id}
      `;
      console.log(`[memory] reconcile: updated #${decision.id}`);
      return { action: "updated", id: decision.id, content: decision.content };
    }

    case "DELETE": {
      if (!similar.some((m) => m.id === decision.id)) {
        console.log(`[memory] reconcile: DELETE for unknown id ${decision.id}, falling back to ADD`);
        const saved = await remember(memory);
        return { action: "added", id: saved.id!, content: saved.content };
      }
      await sql`DELETE FROM memories WHERE id = ${decision.id}`;
      const saved = await remember(memory);
      console.log(`[memory] reconcile: replaced #${decision.id} → added #${saved.id}`);
      return { action: "added", id: saved.id!, content: saved.content, replacedId: decision.id };
    }

    case "NOOP": {
      const existing = similar.find((m) => m.id === decision.id) ?? similar[0];
      console.log(`[memory] reconcile: noop #${existing.id}`);
      return { action: "noop", id: existing.id!, content: existing.content };
    }
  }
}

export async function forget(id: number): Promise<boolean> {
  const result = await sql`
    DELETE FROM memories WHERE id = ${id}
    RETURNING id
  `;
  return result.length > 0;
}

export async function archiveMemory(id: number): Promise<boolean> {
  const result = await sql`
    UPDATE memories SET archived_at = now() WHERE id = ${id} AND archived_at IS NULL
    RETURNING id
  `;
  return result.length > 0;
}

export async function listMemories(
  options: {
    type?: string;
    tags?: string[];
    sessionId?: number | null;
    projectPath?: string | null;
    limit?: number;
    offset?: number;
  } = {},
): Promise<Memory[]> {
  const { type, tags, projectPath, sessionId, limit = 20, offset = 0 } = options;

  const rows = await sql`
    SELECT id, source, session_id, project_path, chat_id, type, content, tags, created_at, updated_at, archived_at
    FROM memories
    WHERE 1=1
      AND archived_at IS NULL
      ${projectPath ? sql`AND (project_path = ${projectPath} OR project_path IS NULL)` : sessionId !== undefined ? sql`AND (session_id = ${sessionId} OR session_id IS NULL)` : sql``}
      ${type ? sql`AND type = ${type}` : sql``}
      ${tags && tags.length > 0 ? sql`AND tags && ${tags}` : sql``}
    ORDER BY created_at DESC
    LIMIT ${limit} OFFSET ${offset}
  `;

  return rows.map((r) => ({
    id: r.id,
    source: r.source,
    sessionId: r.session_id,
    projectPath: r.project_path,
    chatId: r.chat_id,
    type: r.type,
    content: r.content,
    tags: r.tags,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  }));
}
