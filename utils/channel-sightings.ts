/**
 * Finding helyx's own channel messages in a Claude Code transcript.
 *
 * Claude Code does not acknowledge `notifications/claude/channel`. What it does
 * is write the message into the session transcript as a `<channel>` tag that
 * carries our `meta`, including `message_id`. Measured on a live host with
 * Claude Code 2.1.357 (`scripts/probe-channel-delivery.ts`): an idle session
 * records a `user` entry with `origin.kind = "channel"`, a session in the middle
 * of a turn records an `attachment` of type `queued_command`, and both carry the id.
 */

const CHANNEL_TAG_RE = /<channel\s[^>]*>/g;
const HELYX_SOURCE_RE = /\ssource="[^"]*helyx-channel[^"]*"/;

export interface ChannelTag {
  messageId: string | null;
  chatId: string | null;
}

/** The helyx-channel tags in a piece of text, as Claude Code renders them. */
export function channelTags(text: string): ChannelTag[] {
  const tags: ChannelTag[] = [];
  for (const [tag] of text.matchAll(CHANNEL_TAG_RE)) {
    if (!HELYX_SOURCE_RE.test(tag)) continue;
    tags.push({
      messageId: /\smessage_id="([^"]+)"/.exec(tag)?.[1] ?? null,
      chatId: /\schat_id="([^"]+)"/.exec(tag)?.[1] ?? null,
    });
  }
  return tags;
}

/**
 * Every string in an entry that could be an incoming message.
 *
 * Tool calls and results are left out: a session working on helyx itself reads
 * files that quote these tags.
 */
function incomingStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) incomingStrings(item, out);
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.type === "tool_result" || record.type === "tool_use") return out;
    for (const [key, item] of Object.entries(record)) {
      if (key !== "toolUseResult") incomingStrings(item, out);
    }
  }
  return out;
}

export interface Sighting extends ChannelTag {
  /** Where in the transcript the tag was, e.g. `user` or `attachment/queued_command`. */
  shape: string;
  /**
   * `seen`: the message became part of the conversation.
   * `queued`: it is in Claude Code's own waiting line, which proves only that the
   * process received it.
   * `other`: the tag is quoted somewhere, for example in a compaction summary.
   */
  stage: "seen" | "queued" | "other";
  timestamp: string | null;
}

/** The channel messages one transcript entry records. */
export function sightings(entry: Record<string, unknown>): Sighting[] {
  const type = typeof entry.type === "string" ? entry.type : "unknown";
  if (type === "assistant" || entry.isSidechain === true) return [];

  const attachment = entry.attachment as { type?: unknown } | undefined;
  const origin = entry.origin as { kind?: unknown } | undefined;
  const parts = [type];
  if (typeof entry.operation === "string") parts.push(entry.operation);
  if (typeof attachment?.type === "string") parts.push(attachment.type);
  let shape = parts.join("/");
  if (typeof origin?.kind === "string") shape += ` origin=${origin.kind}`;
  if (entry.isMeta === true) shape += " meta";

  let stage: Sighting["stage"] = "other";
  if (type === "user" && origin?.kind === "channel") stage = "seen";
  else if (type === "attachment" && attachment?.type === "queued_command") stage = "seen";
  else if (type === "queue-operation") stage = "queued";

  const known = new Set<string>();
  const out: Sighting[] = [];
  for (const text of incomingStrings(entry)) {
    for (const tag of channelTags(text)) {
      const key = `${tag.chatId}:${tag.messageId}`;
      if (known.has(key)) continue;
      known.add(key);
      out.push({
        ...tag,
        shape,
        stage,
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : null,
      });
    }
  }
  return out;
}
