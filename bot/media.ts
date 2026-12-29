import type { Context } from "grammy";
import { composePrompt } from "../claude/prompt.ts";
import { getProviderInfo, type ContentBlock } from "../claude/client.ts";
import { addMessage } from "../memory/short-term.ts";
import { streamToTelegram } from "./streaming.ts";
import { routeMessage } from "../sessions/router.ts";
import { downloadFile, toHostPath } from "../utils/files.ts";
import { transcribe } from "../utils/transcribe.ts";
import { touchIdleTimer } from "../memory/summarizer.ts";
import { sql } from "../memory/db.ts";
import { logger } from "../logger.ts";
import { appendLog } from "../utils/stats.ts";
import { getBotRef, setPendingInput } from "./handlers.ts";
import { maybeAttachVoice } from "../utils/tts.ts";
import { getForumChatId } from "./forum-cache.ts";
import { NO_SESSION_SELECTED, replyInThread } from "./format.ts";
import { enqueueForTopic, topicQueueKey, getQueueDepth } from "./topic-queue.ts";
import { attachmentFor, isImage, fitsInline, anthropicImageMime } from "../utils/media-attachment.ts";
import { extractReplyContext, renderReplyContext, type MessageWithReply, type ReplyContext } from "../utils/reply-context.ts";



/**
 * What `deliverMedia` reaches through to the rest of the system.
 *
 * A seam rather than module replacement, which was tried first and could not
 * stay: replacing `memory/db.ts` in the module registry re-evaluates everything
 * behind this file — which is most of the bot — and left
 * `services/provider-service.ts` half-initialised for four tests in another
 * file that had nothing to do with media. What a test does to the module
 * registry outlives the test.
 *
 * Only this function goes through it. The rest of the file still calls its
 * imports directly, and gains a seam when something needs one.
 */
export interface MediaDeps {
  sql: typeof sql;
  addMessage: typeof addMessage;
  composePrompt: typeof composePrompt;
  getProviderInfo: typeof getProviderInfo;
  streamToTelegram: typeof streamToTelegram;
  maybeAttachVoice: typeof maybeAttachVoice;
  appendLog: typeof appendLog;
  getBotRef: typeof getBotRef;
}

const PRODUCTION_DEPS: MediaDeps = {
  sql, addMessage, composePrompt, getProviderInfo,
  streamToTelegram, maybeAttachVoice, appendLog, getBotRef,
};

let deps: MediaDeps = PRODUCTION_DEPS;

/** Stand something else in for a test; the returned function puts it back. */
export function setMediaDeps(next: Partial<MediaDeps>): () => void {
  const previous = deps;
  deps = { ...deps, ...next };
  return () => { deps = previous; };
}

/** Why nothing can take this chat's messages. */
function undeliverable(route: { mode: string }): string {
  return route.mode === "unselected"
    ? NO_SESSION_SELECTED
    : "⚠️ Топик не привязан ни к одной сессии.\nИспользуй /project_add чтобы зарегистрировать проект для этого топика.";
}

/**
 * Deliver a downloaded file to Claude (cli queue or standalone LLM).
 *
 * Exported for the tests: the branch below decides whether a picture is seen
 * or merely mentioned, and it is reachable no other way.
 */
export async function deliverMedia(
  ctx: Context,
  route: Awaited<ReturnType<typeof routeMessage>>,
  filePath: string,
  hostPath: string,
  description: string,
  caption: string,
  fileId: string,
  filename?: string,
  mimeType?: string,
  messageId?: number,
  forumTopicId?: number | null,
  // Passed in rather than read from `ctx`: when the file arrived without a
  // caption the delivery happens from the follow-up text message, and it is the
  // picture that was a reply to something, not the sentence about it.
  replyContext?: ReplyContext | null,
): Promise<void> {
  const bot = deps.getBotRef();
  const chatId = String(ctx.chat!.id);
  const fromUser = ctx.from?.username ?? ctx.from?.first_name ?? "user";
  const text = `${description}: ${caption}\n[file: ${hostPath}]`;

  // A session that is restarting gets the file when it is back. It used to fall
  // through to the LLM below, which is not who the file was for.
  if (route.mode === "cli" || (route.mode === "disconnected" && route.sessionId !== 0)) {
    const facts = { description, mimeType, hostPath, filename, caption };
    // Read only when it could be inlined. Pulling a 40 MB video into memory to
    // decide it is not an image would be the cost of asking the question in
    // the wrong order.
    let base64: string | undefined;
    let byteLength: number | undefined;
    if (isImage(facts)) {
      const fileData = await Bun.file(filePath).arrayBuffer();
      byteLength = fileData.byteLength;
      if (fitsInline(byteLength)) base64 = Buffer.from(fileData).toString("base64");
    }
    const attachment = attachmentFor({ ...facts, byteLength }, base64) as unknown as Record<string, unknown>;

    await deps.addMessage({
      sessionId: route.sessionId,
      projectPath: route.projectPath,
      chatId,
      role: "user",
      content: text,
      metadata: { fileId, filePath, messageId },
    });
    await deps.sql`
      INSERT INTO message_queue (session_id, chat_id, from_user, content, message_id, attachments, reply_context)
      VALUES (
        ${route.sessionId}, ${chatId}, ${fromUser}, ${text},
        ${String(messageId ?? "")}, ${JSON.stringify([attachment])},
        ${replyContext ? JSON.stringify(replyContext) : null}
      )
      ON CONFLICT (chat_id, message_id)
        WHERE message_id IS NOT NULL AND message_id != '' AND message_id != 'tool'
      DO NOTHING
    `;
    if (route.mode === "disconnected") {
      await replyInThread(ctx, `⏳ Сессия ${route.sessionName ?? `#${route.sessionId}`} перезапускается. Файл в очереди — доставлю автоматически.`);
    }
    return;
  }

  if (route.mode !== "standalone") {
    await replyInThread(ctx, undeliverable(route));
    return;
  }

  // Standalone
  const sessionId = route.sessionId;
  const { provider } = deps.getProviderInfo();

  await deps.addMessage({
    sessionId,
    projectPath: route.projectPath,
    chatId,
    role: "user",
    content: text,
    metadata: { fileId, filePath, messageId },
  });

  // The same question as the CLI path asks, asked the same way.
  //
  // It used to ask a narrower one — the description only — so a document
  // arriving as `image/png` was inlined for a session and not for a standalone
  // chat. And it had no size limit at all: a forty-megabyte picture went into
  // the request whole, where the other path had guarded against exactly that
  // since it was written.
  const photo = isImage({ description, mimeType });
  if (provider === "anthropic" && photo) {
    try {
      const fileData = await Bun.file(filePath).arrayBuffer();
      if (!fitsInline(fileData.byteLength)) throw new Error("image too large to inline");
      const base64 = Buffer.from(fileData).toString("base64");
      const imageMime = anthropicImageMime(mimeType);
      const captionWithReply = `${renderReplyContext(replyContext)}${caption}`;
      const { system, messages } = await deps.composePrompt(sessionId, chatId, captionWithReply);
      const lastMsg = messages[messages.length - 1];
      const imageBlocks: ContentBlock[] = [
        { type: "image", source: { type: "base64", media_type: imageMime, data: base64 } },
        { type: "text", text: captionWithReply },
      ];
      messages[messages.length - 1] = { role: lastMsg.role, content: imageBlocks };
      deps.appendLog(sessionId, chatId, "llm", "analyzing image...");
      const response = await deps.streamToTelegram(bot, ctx.chat!.id, system, messages, { sessionId, chatId, operation: "chat" }, forumTopicId);
      deps.appendLog(sessionId, chatId, "reply", `image reply sent ${response.length} chars`);
      await deps.addMessage({ sessionId, projectPath: route.projectPath, chatId, role: "assistant", content: response });
      deps.maybeAttachVoice(bot, ctx.chat!.id, response, forumTopicId);
      return;
    } catch (err: any) {
      deps.appendLog(sessionId, chatId, "llm", `image analysis failed: ${err?.message}`, "error");
    }
  }

  await replyInThread(ctx, `Received ${description}. File saved.`);
}

async function handleMedia(
  ctx: Context,
  fileId: string,
  description: string,
  caption?: string,
  filename?: string,
  mimeType?: string,
): Promise<void> {
  const bot = getBotRef();
  const chatId = String(ctx.chat!.id);
  const forumTopicId = ctx.message?.message_thread_id;
  const forumChatId = await getForumChatId();
  const isForumMessage = forumChatId !== null && chatId === forumChatId;

  if (isForumMessage && (!forumTopicId || forumTopicId === 1)) {
    await ctx.reply("💡 General — только команды.\nОткрой топик проекта чтобы работать с сессией.");
    return;
  }

  const route = await routeMessage(chatId, isForumMessage ? forumTopicId : undefined);
  const replyContext = extractReplyContext(ctx.message as MessageWithReply | undefined);

  if (route.mode !== "cli" && route.mode !== "standalone" && route.sessionId === 0) {
    await replyInThread(ctx, undeliverable(route));
    return;
  }

  await ctx.replyWithChatAction("typing");

  let filePath: string;
  try {
    filePath = await downloadFile(bot, fileId, filename);
  } catch (err) {
    logger.error({ err }, "file download failed");
    await replyInThread(ctx, "Failed to download file.");
    return;
  }

  const hostPath = toHostPath(filePath);
  logger.info({ route: route.mode, hostPath }, "media downloaded");

  if (!caption) {
    // No caption — save file and ask what to do with it
    const fileLabel = filename ? `\`${filename}\`` : description;
    await replyInThread(ctx, `📎 ${fileLabel} сохранён. Что с ним сделать?`);
    const origMessageId = ctx.message?.message_id;
    setPendingInput(ctx, async (replyCtx) => {
      const userCaption = replyCtx.message?.text ?? "";
      await deliverMedia(
        replyCtx, route, filePath, hostPath, description,
        userCaption, fileId, filename, mimeType,
        replyCtx.message?.message_id ?? origMessageId,
        isForumMessage ? forumTopicId : null,
        replyContext,
      );
    }, 5 * 60_000); // 5 min TTL — user may take time to decide
    return;
  }

  await deliverMedia(ctx, route, filePath, hostPath, description, caption, fileId, filename, mimeType, ctx.message?.message_id, isForumMessage ? forumTopicId : null, replyContext);
}

export async function handlePhoto(ctx: Context): Promise<void> {
  const photos = ctx.message?.photo;
  if (!photos || photos.length === 0) return;
  // Get highest resolution
  const photo = photos[photos.length - 1];
  await handleMedia(ctx, photo.file_id, "Photo", ctx.message?.caption, undefined, "image/jpeg");
}

export async function handleDocument(ctx: Context): Promise<void> {
  const doc = ctx.message?.document;
  if (!doc) return;
  logger.info({ fileId: doc.file_id, fileName: doc.file_name, mime: doc.mime_type, size: doc.file_size }, "document received");
  await handleMedia(
    ctx,
    doc.file_id,
    `Document (${doc.file_name ?? "file"}, ${doc.mime_type ?? "unknown"})`,
    ctx.message?.caption,
    doc.file_name ?? undefined,
    doc.mime_type ?? undefined,
  );
}

export async function handleVoice(ctx: Context): Promise<void> {
  const bot = getBotRef();
  const voice = ctx.message?.voice;
  if (!voice) return;

  const chatId = String(ctx.chat!.id);
  const forumTopicId = ctx.message?.message_thread_id;
  const forumChatId = await getForumChatId();
  const isForumMessage = forumChatId !== null && chatId === forumChatId;

  if (isForumMessage && (!forumTopicId || forumTopicId === 1)) {
    await ctx.reply("💡 General — только команды.\nОткрой топик проекта чтобы работать с сессией.");
    return;
  }

  const route = await routeMessage(chatId, isForumMessage ? forumTopicId : undefined);
  appendLog(route.sessionId, chatId, "voice", `received ${voice.duration}s, route=${route.mode}`);

  // No mapped session — can't transcribe or queue (nothing to deliver to)
  if (route.mode !== "cli" && route.mode !== "standalone" && route.sessionId === 0) {
    await replyInThread(ctx, undeliverable(route));
    return;
  }

  // Send status immediately (user feedback before queue slot opens).
  // Show "queued" if there's already a task running for this topic so the user
  // knows the message was received and isn't stuck — "downloading" starts once the slot opens.
  const queueKey = topicQueueKey(chatId, isForumMessage ? forumTopicId : null);
  const initialStatus = getQueueDepth(queueKey) > 0
    ? `🎤 Voice message (${voice.duration}s) — queued...`
    : `🎤 Voice message (${voice.duration}s) — downloading...`;
  const statusMsg = await replyInThread(ctx, initialStatus);

  // Track this status message in DB so startup recovery can clean it up if the bot restarts.
  // Must be awaited before the queue task starts to guarantee voiceStatusId is set
  // before clearVoiceStatus() runs in the finally block (fixes race condition F-004).
  let voiceStatusId: number | null = null;
  try {
    const rows = await sql`
      INSERT INTO voice_status_messages (chat_id, thread_id, message_id)
      VALUES (${chatId}, ${forumTopicId ?? null}, ${statusMsg.message_id})
      RETURNING id
    `;
    voiceStatusId = rows[0]?.id ?? null;
  } catch { /* ignore — status tracking is best-effort */ }

  /** Delete the tracking row when voice processing is done (success or failure). */
  const clearVoiceStatus = () => {
    if (voiceStatusId) {
      sql`DELETE FROM voice_status_messages WHERE id = ${voiceStatusId}`.catch(() => {});
    }
  };

  /** Edit statusMsg, retrying once on 429. */
  const updateStatus = async (text: string) => {
    try {
      await bot.api.editMessageText(ctx.chat!.id, statusMsg.message_id, text);
    } catch (err: any) {
      if (err?.error_code === 429) {
        const retryAfter = (err?.parameters?.retry_after ?? 5) * 1000;
        await new Promise((r) => setTimeout(r, retryAfter));
        await bot.api.editMessageText(ctx.chat!.id, statusMsg.message_id, text).catch(() => {});
      }
      // Other errors (e.g. message not modified) — ignore
    }
  };

  // Read before the queue task runs: the task is deferred, and by the time it
  // executes the only thing still holding the reply is this closure.
  const replyContext = extractReplyContext(ctx.message as MessageWithReply | undefined);

  enqueueForTopic(queueKey, async () => {
    try {
      await ctx.replyWithChatAction("typing");

      // Download voice file (30 s timeout is set in downloadFile via AbortSignal.timeout)
      await updateStatus(`🎤 Voice message (${voice.duration}s) — downloading...`);
      let filePath: string;
      try {
        filePath = await downloadFile(bot, voice.file_id);
        appendLog(route.sessionId, chatId, "voice", `downloaded: ${filePath}`);
      } catch (err: any) {
        logger.error({ err }, "voice download failed");
        appendLog(route.sessionId, chatId, "voice", `download failed: ${err}`, "error");
        const reason = err?.message ?? String(err);
        await updateStatus(`🎤 Failed to download voice message.\n${reason}`);
        return;
      }

      // Transcribe — with live elapsed-time progress updates
      await updateStatus("🎤 Transcribing speech...");
      const fileData = await Bun.file(filePath).arrayBuffer();

      const transcribeStart = Date.now();
      let progressTimer: ReturnType<typeof setInterval> | null = null;
      let progressCancelled = false;

      if (voice.duration >= 10) {
        progressTimer = setInterval(() => {
          if (progressCancelled) return;
          const elapsed = Math.round((Date.now() - transcribeStart) / 1000);
          updateStatus(`🎤 Transcribing... (${elapsed}s)`).catch(() => {});
        }, 5000);
      }

      let text: string | null;
      try {
        text = await transcribe(fileData, "voice.ogg", voice.mime_type ?? "audio/ogg", {
          sessionId: route.sessionId,
          chatId,
          audioDurationSec: voice.duration,
        });
      } finally {
        progressCancelled = true;
        if (progressTimer) clearInterval(progressTimer);
      }

      if (text) {
        appendLog(route.sessionId, chatId, "voice", `transcribed: ${text.slice(0, 80)}`);

        const content = `🎤 ${text}`;

        if (route.mode === "cli" || route.mode === "disconnected") {
          // Dedup: Telegram may retry the webhook if transcription takes too long.
          // Skip if this message_id is already in the queue.
          const tgMsgId = String(ctx.message?.message_id ?? "");
          if (tgMsgId) {
            const dup = await sql`
              SELECT id FROM message_queue WHERE chat_id = ${chatId} AND message_id = ${tgMsgId} LIMIT 1
            `;
            if (dup.length > 0) {
              appendLog(route.sessionId, chatId, "voice", `duplicate message_id=${tgMsgId}, skipping`);
              await updateStatus(`🎤 Transcribed (already queued): ${text}`);
              return;
            }
          }
          await addMessage({
            sessionId: route.sessionId,
            projectPath: route.projectPath,
            chatId,
            role: "user",
            content,
            metadata: { voiceFile: filePath, messageId: ctx.message?.message_id },
          });
          await sql`
            INSERT INTO message_queue (session_id, chat_id, from_user, content, message_id, attachments, reply_context)
            VALUES (
              ${route.sessionId}, ${chatId},
              ${ctx.from?.username ?? ctx.from?.first_name ?? "user"},
              ${content}, ${tgMsgId},
              ${JSON.stringify({ isVoice: true })},
              ${replyContext ? JSON.stringify(replyContext) : null}
            )
          `;
          if (route.mode === "disconnected") {
            const sessionLabel = route.sessionName ?? `#${route.sessionId}`;
            await updateStatus(`🎤 Transcribed: ${text}\n⏳ Сессия ${sessionLabel} перезапускается — доставлю автоматически.`);
          } else {
            await updateStatus(`🎤 Transcribed: ${text}`);
          }
          appendLog(route.sessionId, chatId, "queue", `voice message queued for ${route.mode}`);
          // 👀 — same reaction the text-handler sets; voice handler path skips text-handler
          if (ctx.message?.message_id) {
            ctx.api.setMessageReaction(ctx.chat!.id, ctx.message.message_id, [{ type: "emoji", emoji: "👀" }]).catch(() => {});
          }
          if (route.mode === "cli") touchIdleTimer(route.sessionId, chatId, route.projectPath);
        } else if (route.mode === "standalone") {
          await updateStatus(`🎤 Transcribed: ${text}`);
          await addMessage({
            sessionId: route.sessionId,
            projectPath: route.projectPath,
            chatId,
            role: "user",
            content,
            metadata: { voiceFile: filePath, messageId: ctx.message?.message_id },
          });
          const { system, messages } = await composePrompt(route.sessionId, chatId, `${renderReplyContext(replyContext)}${content}`);
          appendLog(route.sessionId, chatId, "llm", "streaming voice response...");
          const response = await streamToTelegram(bot, ctx.chat!.id, system, messages, { sessionId: route.sessionId, chatId, operation: "chat" }, isForumMessage ? forumTopicId : undefined);
          appendLog(route.sessionId, chatId, "reply", `voice reply sent ${response.length} chars`);
          await addMessage({ sessionId: route.sessionId, projectPath: route.projectPath, chatId, role: "assistant", content: response });
          maybeAttachVoice(bot, ctx.chat!.id, response, isForumMessage ? forumTopicId : null);
          touchIdleTimer(route.sessionId, chatId, route.projectPath);
        }
      } else {
        appendLog(route.sessionId, chatId, "voice", "transcription failed", "error");
        await updateStatus("🎤 Failed to transcribe. Sending as file...");
        await handleMedia(ctx, voice.file_id, `Voice message (${voice.duration}s, not transcribed)`);
      }
    } catch (err: any) {
      logger.error({ err }, "voice handler failed");
      appendLog(route.sessionId, chatId, "voice", `handler error: ${err?.message ?? err}`, "error");
      await updateStatus(`🎤 Error: ${err?.message ?? "unknown error"}`);
    } finally {
      clearVoiceStatus();
    }
  });
}

export async function handleVideo(ctx: Context): Promise<void> {
  const video = ctx.message?.video;
  if (!video) return;
  await handleMedia(
    ctx,
    video.file_id,
    `Video (${video.duration}s)`,
    ctx.message?.caption,
    video.file_name ?? undefined,
  );
}

export async function handleVideoNote(ctx: Context): Promise<void> {
  const vn = ctx.message?.video_note;
  if (!vn) return;
  await handleMedia(ctx, vn.file_id, `Video message (${vn.duration}s)`);
}

export async function handleSticker(ctx: Context): Promise<void> {
  const sticker = ctx.message?.sticker;
  if (!sticker) return;
  const emoji = sticker.emoji ?? "";
  const text = `Sticker ${emoji} (${sticker.set_name ?? "no set"})`;
  // Don't download sticker, just notify
  const chatId = String(ctx.chat!.id);
  const route = await routeMessage(chatId);

  if (route.mode === "cli") {
    await sql`
      INSERT INTO message_queue (session_id, chat_id, from_user, content, message_id)
      VALUES (
        ${route.sessionId},
        ${chatId},
        ${ctx.from?.username ?? ctx.from?.first_name ?? "user"},
        ${text},
        ${String(ctx.message?.message_id ?? "")}
      )
    `;
  }
}
