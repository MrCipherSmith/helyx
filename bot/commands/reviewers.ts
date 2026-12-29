/**
 * `/reviewers` — manage the independent code reviewers.
 *
 * The review pipeline runs every enabled reviewer in parallel on a review
 * request (see `services/reviewer-service.ts`). These commands list them,
 * add/remove them, pick their models, and check whether each is currently
 * available (Codex login, provider balance).
 */

import type { Context } from "grammy";
import {
  CLAUDE_DEFAULT_MODEL,
  defaultReviewers,
  getReviewerStatuses,
  getReviewers,
  setReviewers,
  type Reviewer,
} from "../../services/reviewer-service.ts";
import { providerService } from "../../services/provider-service.ts";

/**
 * Render one reviewer line for /reviewers.
 *
 * The target is read from the kind rather than from "is it codex": with a third
 * CLI kind the old ternary rendered `provider #undefined` for it.
 */
export function renderReviewer(r: Reviewer): string {
  const target = r.kind === "provider" ? `provider #${r.providerId}` : r.kind;
  return `${r.enabled ? "🟢" : "⚪️"} ${r.id} — ${r.model} (${target})`;
}

export async function handleReviewers(ctx: Context): Promise<void> {
  const reviewers = await getReviewers();
  const lines = reviewers.map(renderReviewer);
  const header = "Reviewers (run in parallel on a review):\n";
  await ctx.reply(header + (lines.join("\n") || "(none)") + "\n\nUse /reviewers_status, /reviewers_add, /reviewers_remove <id>, /reviewers_default, /reviewers_auto.");
}

export async function handleReviewersStatus(ctx: Context): Promise<void> {
  const statuses = await getReviewerStatuses();
  // Three states, not two. A reviewer nothing has tested is not green: that
  // tick used to mean "no probe exists for this backend" and read as "fine".
  const lines = statuses.map((s) => {
    const mark = !s.probed ? "⚪" : s.available ? "🟢" : "🔴";
    return `${mark} ${s.label} (${s.model}) — ${s.detail}`;
  });
  await ctx.reply("Reviewer availability:\n" + (lines.join("\n") || "(none)"));
}

export async function handleReviewersAdd(ctx: Context): Promise<void> {
  const args = (ctx.message?.text ?? "").replace(/^\/reviewers_add\s*/, "").trim();
  const parts = args.split(/\s+/).filter(Boolean);

  if (parts[0] === "codex") {
    const model = parts[1] ?? process.env.CODEX_MODEL ?? "gpt-5.6-sol";
    const reviewers = await getReviewers();
    if (reviewers.some((r) => r.id === "codex")) {
      await ctx.reply("Codex reviewer already exists. Use /reviewers_remove codex first, or pick its model in config.");
      return;
    }
    await setReviewers([...reviewers, { id: "codex", kind: "codex", model, enabled: true }]);
    await ctx.reply(`Added Codex reviewer (${model}).`);
    return;
  }

  if (parts[0] === "claude") {
    const model = parts[1] ?? CLAUDE_DEFAULT_MODEL;
    const reviewers = await getReviewers();
    if (reviewers.some((r) => r.id === "claude")) {
      await ctx.reply("Claude reviewer already exists. Use /reviewers_remove claude first.");
      return;
    }
    await setReviewers([...reviewers, { id: "claude", kind: "claude", model, enabled: true }]);
    await ctx.reply(`Added Claude reviewer (${model}) — runs on the Claude Code CLI subscription.`);
    return;
  }

  if (parts[0] === "provider") {
    const [ref, model] = [parts[1], parts[2]];
    if (!ref || !model) {
      await ctx.reply("Usage: /reviewers_add provider <name|id> <model>\n  e.g. /reviewers_add provider DeepSeek deepseek-v4-pro");
      return;
    }
    const provider = /^\d+$/.test(ref)
      ? await providerService.get(Number(ref))
      : await providerService.getByName(ref);
    if (!provider) {
      await ctx.reply(`Provider "${ref}" not found. See /providers.`);
      return;
    }
    const id = `provider:${provider.id}`;
    const reviewers = await getReviewers();
    if (reviewers.some((r) => r.id === id)) {
      await ctx.reply(`A reviewer for ${provider.name} already exists. Remove it first: /reviewers_remove ${id}`);
      return;
    }
    await setReviewers([...reviewers, { id, kind: "provider", providerId: provider.id, model, enabled: true }]);
    await ctx.reply(`Added ${provider.name} reviewer (${model}).`);
    return;
  }

  // Underscored, because that is what this handler parses. The printed form
  // used the spaced one, so an operator who typed back what they were shown
  // landed on this same usage text.
  await ctx.reply(
    "Usage:\n  /reviewers_add codex [model]\n  /reviewers_add claude [model]\n  /reviewers_add provider <name|id> <model>",
  );
}

export async function handleReviewersRemove(ctx: Context): Promise<void> {
  const id = (ctx.message?.text ?? "").replace(/^\/reviewers_remove\s*/, "").trim();
  if (!id) {
    await ctx.reply("Usage: /reviewers_remove <id>  (e.g. codex, provider:4)");
    return;
  }
  const reviewers = await getReviewers();
  const next = reviewers.filter((r) => r.id !== id);
  if (next.length === reviewers.length) {
    await ctx.reply(`No reviewer with id "${id}".`);
    return;
  }
  await setReviewers(next);
  await ctx.reply(`Removed reviewer "${id}".`);
}

export async function handleReviewersDefault(ctx: Context): Promise<void> {
  const defaults = await defaultReviewers();
  await setReviewers(defaults);
  await ctx.reply("Reviewers reset to default:\n" + defaults.map(renderReviewer).join("\n"));
}
