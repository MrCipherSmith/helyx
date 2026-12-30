# Memory System

Helyx has a two-layer memory system: short-term per session, and long-term semantic across sessions.

---

## Short-Term Memory

**Scope:** Per session  
**Storage:** In-memory cache + PostgreSQL `messages` table  
**Window:** Last 20 messages (sliding window)

Each session maintains a sliding window of recent messages. These are loaded as conversation history when Claude CLI starts a new session in the same project, providing continuity.

When the window overflows or the session becomes idle, automatic summarization kicks in.

---

## Long-Term Memory

**Scope:** Per project (shared across all sessions in the same project)  
**Storage:** PostgreSQL with pgvector extension  
**Model:** Ollama `nomic-embed-text` (768 dimensions)

Long-term memories are stored as text with vector embeddings for semantic search. When you ask `/recall "how did we handle auth"`, the system finds semantically similar memories even if they don't contain those exact words.

### Memory types and retention

| Type | Default TTL | Created by |
|---|---|---|
| `fact` | 90 days | `/remember`, reconciliation |
| `summary` | 60 days | Auto-summarization on exit |
| `decision` | 180 days | Work summaries |
| `note` | 30 days | Manual `/remember` |
| `project_context` | 180 days | Session exit summaries |

Configure TTL via env vars: `MEMORY_TTL_FACT_DAYS`, `MEMORY_TTL_SUMMARY_DAYS`, etc.

---

## Smart Reconciliation

When new memories are saved (via `/remember` or work summaries), the system does **not** blindly insert. Instead:

1. Vector search finds top-K similar existing memories (`MEMORY_RECONCILE_TOP_K`, default: 5)
2. A remote model compares the new memory against similar ones
3. Decides: `ADD` / `UPDATE` / `DELETE` / `NOOP`
4. Executes only the necessary operation

This prevents memory from accumulating duplicates over time.

**Which model decides:** Claude Haiku with `ANTHROPIC_API_KEY`; otherwise the `SUMMARIZE_API_*` model; otherwise Google AI or OpenRouter. The local Ollama model is never asked, because the answer can delete or overwrite a memory.

**Config:**
```env
MEMORY_SIMILARITY_THRESHOLD=0.35   # Cosine distance threshold (lower = stricter match)
MEMORY_RECONCILE_TOP_K=5           # How many similar memories to compare
```

**Replies from `/remember`:**
- `Saved (#42)` — new memory added
- `Updated #38` — existing memory updated
- `Already known (#38)` — no change needed

**Fallback:** If Ollama is unavailable, or no remote model is configured or answers, the memory is saved as it is. Nothing is lost, but duplicates are possible.

---

## Auto-Summarization

When a session becomes idle (15 min) or disconnects, the recent conversation is summarized:

1. Messages are sent to a model for summarization (see below)
2. Summary is structured: `[DECISIONS][FILES][PROBLEMS][PENDING][CONTEXT]`
3. Summary is embedded and saved as a `project_context` memory
4. Raw messages are archived with a TTL (`ARCHIVE_TTL_DAYS`, default: 30 days)

**Which model summarizes**, in this order:

1. `SUMMARIZE_API_KEY` + `SUMMARIZE_API_MODEL` — any OpenAI-compatible API. `SUMMARIZE_API_BASE_URL` selects it (OpenRouter by default)
2. `SUMMARIZE_MODEL` — a local Ollama model
3. The main LLM provider (`ANTHROPIC_API_KEY`, Google AI, OpenRouter or Ollama)

Text for `SUMMARIZE_API_*` is scanned for secrets with `keryx` first. If the scan finds one or cannot run, that text goes to no remote model; a local model may still summarize it. The Docker image includes `keryx`; on the host, where the supervisor also makes summaries, install it yourself.

After changing any `SUMMARIZE_*` value, recreate the bot container (`docker compose up -d bot`) and restart the admin daemon (`bun scripts/restart-admin-daemon.ts`), because both make summaries.

This means that when you start a new session on the same project, Claude loads the last project context summary as system context — providing a briefing without replaying all raw messages.

---

## Work Summary on Exit

When a **local** session exits (e.g., you `Ctrl+C` out of `helyx start`), the session generates a work summary:

- Structured format: `[DECISIONS][FILES][PROBLEMS][PENDING][CONTEXT]`
- Vectorized and saved to long-term memory as `project_context`
- Raw messages archived (deleted after `ARCHIVE_TTL_DAYS`)

This is more detailed than idle summarization — it captures the full arc of what was done in the session.

---

## Telegram Commands

| Command | Description |
|---|---|
| `/remember [text]` | Save to long-term memory, bound to current session's project |
| `/recall [query]` | Semantic search through project memories |
| `/memories` | List recent memories for this project |
| `/forget [id]` | Delete a memory by ID |
| `/memory_export [project_path]` | Export all active memories as a JSON file |
| `/memory_import` | Import memories from export file (send file with this as caption) |
| `/summarize` | Force conversation summarization now |
| `/clear` | Clear current session's short-term context |

---

## Memory Export / Import

Memories can be backed up and restored between bot instances.

### Export

```
/memory_export
```

Exports all non-archived memories as a JSON file. Optionally filter by project:

```
/memory_export /home/user/myproject
```

The file contains a manifest with `exported_at`, `total`, `filters`, and a `memories` array — each entry with `id`, `source`, `type`, `content`, `tags`, `project_path`, `created_at`, `updated_at`.

### Import

Send the exported `.json` file to the bot chat with `/memory_import` as the caption.

The importer runs Smart Reconciliation on each memory — duplicates are detected and updated rather than inserted blindly. The reply shows:
- `✅ Added: N` — new memories inserted
- `🔄 Updated: N` — existing memories updated
- `⏭ Skipped: N` — duplicates or invalid entries

---

## MCP Tools (for Claude CLI)

| Tool | Description |
|---|---|
| `remember` | Save to long-term memory with semantic embedding |
| `recall` | Semantic search through memories |
| `forget` | Delete a memory by ID |
| `list_memories` | List recent memories |
| `search_project_context` | Semantic search over project work summaries and prior session context |
| `scan_project_knowledge` | Scan a project directory and save structural knowledge (tech stack, architecture, entry points, setup) to long-term memory. Params: `project_path` (optional, defaults to the session's project), `force_rescan` (optional boolean, default `false` — archives existing project knowledge and rescans from scratch) |

---

## Requirements

Long-term memory requires **Ollama** running on the host with the `nomic-embed-text` model:

```bash
# Install Ollama
curl -fsSL https://ollama.ai/install.sh | sh

# Pull the embedding model
ollama pull nomic-embed-text
```

Without Ollama, the bot still works but:
- `/recall` and semantic search won't function
- Memory will fall back to plain insert (no reconciliation)
- Work summaries are still generated but not embedded
