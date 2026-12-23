import { eq } from "drizzle-orm";
import type { Message } from "discord.js";
import { discordChannelConfigs, discordLinks } from "@warfork-ranked/db";
import { normalizeRegionSlug } from "@warfork-ranked/shared";
import { serializeError } from "../logger.js";
import { buildWhoEmbed, NO_MENTIONS } from "../services/embeds.js";
import {
  MAX_EXPIRE_MINUTES,
  MIN_EXPIRE_MINUTES,
  resolveChannelContext,
  updateUserExpireMinutes,
} from "../services/pickupEngine.js";
import { loadScopeSnapshot } from "../services/stickyPanel.js";
import type { BotRuntimeContext } from "./context.js";
import {
  executeCancelAction,
  executeJoinQueueAction,
  executeRemoveQueueAction,
} from "./pickupCommands.js";

export type ParsedTextCommand =
  | { type: "add"; args: string }
  | { type: "remove"; args: string }
  | { type: "who"; args: string }
  | { type: "expire"; args: string }
  | { type: "cancel" };

export interface TextRouterConfig {
  textPrefix: string;
  shorthandEnabled: boolean;
}

const PURE_NUMBER_REGEX = /^\d+$/;

/**
 * Pure parser for opt-in classic text pickup shortcuts.
 * Returns `null` for non-commands and unrecognized prefixed commands so the bot
 * coexists cleanly alongside PUBobot2 without ever spamming "Unknown command".
 */
export function parseTextPickupCommand(
  rawContent: string,
  config: TextRouterConfig,
): ParsedTextCommand | null {
  const trimmed = rawContent.trim();
  if (!trimmed) {
    return null;
  }

  // 1. Shorthand syntax (`++`, `--`, `+<region> [pool]`, `-<region> [pool]`)
  if (config.shorthandEnabled) {
    if (trimmed === "++") {
      return { type: "add", args: "" };
    }
    if (trimmed.startsWith("++") && /^\+\+\s+/.test(trimmed)) {
      return { type: "add", args: trimmed.slice(2).trim() };
    }
    if (trimmed === "--") {
      return { type: "remove", args: "" };
    }
    if (trimmed.startsWith("--") && /^--\s+/.test(trimmed)) {
      return { type: "remove", args: trimmed.slice(2).trim() };
    }
    if (trimmed.startsWith("+") && !trimmed.startsWith("++")) {
      const rest = trimmed.slice(1).trim();
      const firstToken = rest.split(/\s+/)[0] ?? "";
      // Ignore "+1" / "+100" chat reactions
      if (firstToken && !PURE_NUMBER_REGEX.test(firstToken) && /^[a-z]/i.test(firstToken)) {
        return { type: "add", args: rest };
      }
    }
    if (trimmed.startsWith("-") && !trimmed.startsWith("--")) {
      const rest = trimmed.slice(1).trim();
      const firstToken = rest.split(/\s+/)[0] ?? "";
      if (firstToken && !PURE_NUMBER_REGEX.test(firstToken) && /^[a-z]/i.test(firstToken)) {
        return { type: "remove", args: rest };
      }
    }
  }

  // 2. Prefixed commands (`!add`, `!remove`, `!rem`, `!who`, `!expire`, `!cancel`)
  const prefix = config.textPrefix;
  if (!prefix || !trimmed.startsWith(prefix)) {
    return null;
  }

  const afterPrefix = trimmed.slice(prefix.length).trim();
  if (!afterPrefix) {
    return null;
  }

  const spaceIdx = afterPrefix.search(/\s/);
  const command = (
    spaceIdx === -1 ? afterPrefix : afterPrefix.slice(0, spaceIdx)
  ).toLowerCase();
  const args = spaceIdx === -1 ? "" : afterPrefix.slice(spaceIdx).trim();

  switch (command) {
    case "add":
      return { type: "add", args };
    case "remove":
    case "rem":
      return { type: "remove", args };
    case "who":
      return { type: "who", args };
    case "expire":
      return { type: "expire", args };
    case "cancel":
      return { type: "cancel" };
    default:
      // Silently ignore unknown commands for PUBobot2 coexistence
      return null;
  }
}

export async function handleTextMessage(
  message: Message,
  ctx: BotRuntimeContext,
): Promise<void> {
  if (message.author.bot || !message.guildId) {
    return;
  }

  const content = message.content?.trim();
  if (!content) {
    return;
  }

  const rows = await ctx.db
    .select()
    .from(discordChannelConfigs)
    .where(eq(discordChannelConfigs.channelId, message.channelId))
    .limit(1);

  const cfg = rows[0];
  if (
    !cfg ||
    !cfg.textCommandsEnabled ||
    (cfg.mode !== "pickup" && cfg.mode !== "both")
  ) {
    return;
  }

  const parsed = parseTextPickupCommand(content, {
    textPrefix: cfg.textPrefix,
    shorthandEnabled: cfg.shorthandEnabled,
  });
  if (!parsed) {
    return;
  }

  try {
    if (parsed.type === "add") {
      const res = await executeJoinQueueAction(ctx, {
        discordUserId: message.author.id,
        guildId: message.guildId,
        channelId: message.channelId,
        rawQueueInput: parsed.args,
      });
      await message.reply({
        content: res.replyText,
        allowedMentions: { parse: [], repliedUser: true },
      });
      return;
    }

    if (parsed.type === "remove") {
      const res = await executeRemoveQueueAction(ctx, {
        discordUserId: message.author.id,
        guildId: message.guildId,
        channelId: message.channelId,
        rawQueueInput: parsed.args,
      });
      await message.reply({
        content: res.replyText,
        allowedMentions: { parse: [], repliedUser: true },
      });
      return;
    }

    if (parsed.type === "who") {
      const chCtx = await resolveChannelContext(
        ctx.db,
        message.guildId,
        message.channelId,
      );
      const regionFilter = parsed.args
        ? normalizeRegionSlug(parsed.args)
        : null;
      if (parsed.args && !regionFilter) {
        await message.reply({
          content: `Unrecognized region "${parsed.args}".`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const snapshot = await loadScopeSnapshot(ctx.db, {
        poolScope: chCtx.poolScope,
        regionFilter,
        allowedRegions: chCtx.allowedRegions,
      });
      const embed = buildWhoEmbed({
        scopeLabel: chCtx.scopeLabel,
        regionFilter,
        buckets: snapshot.buckets,
        activeMatches: snapshot.activeMatches,
      });
      await message.reply({
        embeds: [embed],
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "expire") {
      const linkRows = await ctx.db
        .select({ steamId: discordLinks.steamId })
        .from(discordLinks)
        .where(eq(discordLinks.discordUserId, message.author.id))
        .limit(1);
      if (!linkRows[0]) {
        await message.reply({
          content: `Link your Steam account first via ${ctx.env.publicSiteUrl}/profile and \`/link\`.`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const minutes = Number.parseInt(parsed.args, 10);
      if (
        !Number.isSafeInteger(minutes) ||
        minutes < MIN_EXPIRE_MINUTES ||
        minutes > MAX_EXPIRE_MINUTES
      ) {
        await message.reply({
          content: `Usage: \`${cfg.textPrefix}expire <minutes>\` (${MIN_EXPIRE_MINUTES}-${MAX_EXPIRE_MINUTES}).`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const res = await updateUserExpireMinutes(
        ctx.db,
        message.author.id,
        minutes,
      );
      await message.reply({
        content: `✅ Set your queue auto-expiry to **${res.expireMinutes} minutes**.`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "cancel") {
      const res = await executeCancelAction(ctx, {
        discordUserId: message.author.id,
        mode: "set",
      });
      await message.reply({
        content: res.replyText,
        allowedMentions: NO_MENTIONS,
      });
    }
  } catch (err: unknown) {
    ctx.logger.error("text_command_handler_error", {
      channelId: message.channelId,
      command: parsed.type,
      error: serializeError(err),
    });
  }
}
