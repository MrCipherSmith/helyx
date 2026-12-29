/**
 * The buttons under a review card, and `/reviewers_auto` — which projects get one.
 *
 * The supervisor posts the card from the host; the taps arrive here, in the bot.
 * What they share is the `review_cards` row, so every answer is rendered from it
 * rather than from the message, whose formatting Telegram strips.
 */

import { InputFile, type Context } from "grammy";
import type postgres from "postgres";
import { sql as defaultSql } from "../../memory/db.ts";
import { logger } from "../../logger.ts";
import { branchSlug } from "../../services/review-artifacts.ts";
import {
  autoReviewCallbackData,
  getReviewCard,
  listAutoReview,
  parseReviewCallback,
  renderFullReport,
  renderReviewCard,
  reviewCardKeyboard,
  sendCardToSession,
  setAutoReview,
  skipReviewCard,
  type AutoReviewProject,
  type DecisionResult,
  type Keyboard,
  type ReviewCard,
} from "../../services/review-card.ts";
import { replyInThread } from "../format.ts";

const GONE = "Этой карточки больше нет";

async function redraw(ctx: Context, card: ReviewCard): Promise<void> {
  await ctx.editMessageText(renderReviewCard(card), {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: reviewCardKeyboard(card) },
  }).catch((err: unknown) => logger.warn({ err, cardId: card.id }, "review card: could not redraw"));
}

export async function handleReviewCardCallback(
  ctx: Context,
  data: string,
  sql: postgres.Sql = defaultSql,
): Promise<void> {
  const callback = parseReviewCallback(data);
  if (!callback) {
    await ctx.answerCallbackQuery({ text: "Unknown action" });
    return;
  }

  try {
    if (callback.action === "auto") {
      const known = await setAutoReview(sql, callback.projectId, callback.enabled);
      await ctx.answerCallbackQuery({ text: !known ? "Проект не найден" : callback.enabled ? "Включено" : "Выключено" });
      await ctx.editMessageReplyMarkup({
        reply_markup: { inline_keyboard: autoReviewKeyboard(await listAutoReview(sql)) },
      }).catch(() => {});
      return;
    }

    if (callback.action === "report") {
      const card = await getReviewCard(sql, callback.cardId);
      await ctx.answerCallbackQuery(card ? undefined : { text: GONE });
      if (!card) return;
      const threadId = ctx.callbackQuery?.message?.message_thread_id;
      await ctx.replyWithDocument(
        new InputFile(Buffer.from(renderFullReport(card), "utf-8"), `review-${branchSlug(card.branch)}.md`),
        threadId ? { message_thread_id: threadId } : {},
      );
      return;
    }

    const result: DecisionResult = callback.action === "skip"
      ? await skipReviewCard(sql, callback.cardId)
      : await sendCardToSession(sql, callback.cardId, {
          chatId: String(ctx.chat?.id ?? ""),
          user: ctx.from?.username ?? ctx.from?.first_name ?? "user",
        });

    switch (result.status) {
      case "done":
        await ctx.answerCallbackQuery({ text: callback.action === "skip" ? "Пропущено" : "Отправил в сессию" });
        await redraw(ctx, result.card);
        return;
      case "decided":
        await ctx.answerCallbackQuery({ text: "По этой карточке уже есть решение" });
        await redraw(ctx, result.card);
        return;
      case "no-session":
        // The card stays open: the same button works once the session is up.
        await ctx.answerCallbackQuery({
          text: "Сессия проекта не запущена. Запусти её в /projects и нажми ещё раз.",
          show_alert: true,
        });
        return;
      case "unknown":
        await ctx.answerCallbackQuery({ text: GONE });
    }
  } catch (err) {
    logger.error({ err, data }, "review card callback failed");
    await ctx.answerCallbackQuery({ text: "Не получилось, попробуй ещё раз" }).catch(() => {});
  }
}

export function autoReviewKeyboard(projects: AutoReviewProject[]): Keyboard {
  return projects.map((p) => {
    const mark = p.autoReview === null ? "▫️" : p.autoReview ? "🟢" : "⚪️";
    return [{ text: `${mark} ${p.name}`, callback_data: autoReviewCallbackData(p.id, !p.autoReview) }];
  });
}

export async function handleReviewersAuto(ctx: Context): Promise<void> {
  const projects = await listAutoReview(defaultSql);
  if (projects.length === 0) {
    await replyInThread(ctx, "No projects configured.\nUse /project_add to add one.");
    return;
  }
  await replyInThread(
    ctx,
    "🔍 <b>Автоматическое ревью по проектам</b>\n\n" +
      "Когда ветка проекта перестаёт меняться, её проверяют все включённые ревьюеры, " +
      "а находки приходят карточкой в топик проекта.\n\n" +
      "⚠️ Дифф проекта уходит всем ревьюерам из /reviewers, в том числе внешним провайдерам.\n\n" +
      "🟢 включено · ⚪️ выключено · ▫️ не задано (работает только для самого helyx)",
    { parse_mode: "HTML", reply_markup: { inline_keyboard: autoReviewKeyboard(projects) } },
  );
}
