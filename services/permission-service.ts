import { sql } from "../memory/db.ts";
import { logger } from "../logger.ts";
import { storeAlwaysRule } from "../utils/auto-approve.ts";

export type PermissionStatus = "pending" | "approved" | "rejected" | "expired";

/**
 * When a pending request can no longer have anyone waiting on it: the channel
 * gives up after ten minutes, plus a margin for a slow last poll.
 */
export const PERMISSION_STALE_AFTER_MS = 11 * 60_000;

export interface AnsweredPermission {
  id: string;
  tool_name: string;
  session_id: number;
  rendered_body: string | null;
}

const VALID_TRANSITIONS: Record<PermissionStatus, PermissionStatus[]> = {
  pending: ["approved", "rejected", "expired"],
  approved: [],
  rejected: [],
  expired: [],
};

export class PermissionService {
  constructor(private readonly db: typeof sql = sql) {}

  /**
   * Transition a permission request to a new status.
   * Idempotent: already-terminal states are silently ignored.
   * Returns true if the transition was applied, false if the request
   * doesn't exist or the transition is invalid.
   */
  async transition(id: string, next: PermissionStatus): Promise<boolean> {
    const rows = await this.db`SELECT status FROM permission_requests WHERE id = ${id}`;
    if (!rows[0]) return false;
    const current = rows[0].status as PermissionStatus;
    if (!VALID_TRANSITIONS[current]?.includes(next)) return false;
    await this.db`UPDATE permission_requests SET status = ${next} WHERE id = ${id}`;
    return true;
  }

  /**
   * Answer a pending request, from whichever surface the operator used.
   *
   * One statement decides and records, so two taps — or a tap and a timeout —
   * cannot both win. Returns null when the request is not pending any more.
   */
  async answer(id: string, response: "allow" | "deny", chatId?: string): Promise<AnsweredPermission | null> {
    const [row] = await this.db`
      UPDATE permission_requests
      SET response = ${response}, status = ${response === "allow" ? "approved" : "rejected"}
      WHERE id = ${id} AND status = 'pending' ${chatId === undefined ? this.db`` : this.db`AND chat_id = ${chatId}`}
      RETURNING id, tool_name, session_id, rendered_body
    `;
    return (row as AnsweredPermission | undefined) ?? null;
  }

  /**
   * Allow a request and remember it for its project.
   *
   * `remembered` is false when this request can only be allowed once, or when
   * the rule could not be written: a settings file must not hold up Claude.
   *
   * The rule is written first because the channel reloads its rules the moment
   * it sees the answer.
   */
  async answerAlways(
    id: string,
    claudeDir: string | undefined,
    chatId?: string,
  ): Promise<(AnsweredPermission & { remembered: boolean }) | null> {
    const [row] = await this.db`
      SELECT pr.always_pattern, s.project_path
      FROM permission_requests pr
      JOIN sessions s ON s.id = pr.session_id
      WHERE pr.id = ${id} AND pr.status = 'pending' ${chatId === undefined ? this.db`` : this.db`AND pr.chat_id = ${chatId}`}
    `;
    let remembered = false;
    if (claudeDir && row?.always_pattern && row.project_path) {
      try {
        await storeAlwaysRule(claudeDir, row.project_path as string, row.always_pattern as string);
        remembered = true;
      } catch (err) {
        logger.error({ err, id }, "failed to store auto-approve rule");
      }
    }
    const answered = await this.answer(id, "allow", chatId);
    return answered && { ...answered, remembered };
  }

  /**
   * On startup, expire any pending requests older than timeoutMs that
   * were left pending by a previous process that crashed mid-timeout.
   */
  async expireStale(timeoutMs: number): Promise<number> {
    const result = await this.db`
      UPDATE permission_requests
      SET status = 'expired'
      WHERE status = 'pending'
        AND created_at < NOW() - make_interval(secs => ${timeoutMs / 1000})
      RETURNING id
    `;
    return result.length;
  }
}

export const permissionService = new PermissionService();
