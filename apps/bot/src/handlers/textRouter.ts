import { eq } from "drizzle-orm";
import type { Message } from "discord.js";
import {
  discordChannelConfigs,
  type Database,
  type DiscordChannelConfig,
} from "@warfork-ranked/db";
import {
  normalizeRegionSlug,
  parseQueueSpec,
  sanitizeEchoInput,
  type PickupGametype,
} from "@warfork-ranked/shared";
import { serializeError } from "../logger.js";
import { buildWhoEmbed, NO_MENTIONS } from "../services/embeds.js";
import {
  MAX_EXPIRE_MINUTES,
  MIN_EXPIRE_MINUTES,
  resolveChannelContext,
  updateUserExpireMinutes,
} from "../services/pickupEngine.js";
import { captureDiscordDisplayName } from "../services/playerContext.js";
import { loadScopeSnapshot } from "../services/stickyPanel.js";
import {
  executeH2hAction,
  executeLastGamesAction,
  executeMapsAction,
  executePromoteAction,
  executeServersAction,
  executeStatsAction,
  executeTopAction,
} from "./communityCommands.js";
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
  | { type: "cancel" }
  | { type: "top"; args: string }
  | { type: "stats"; args: string }
  | { type: "lastgame"; args: string }
  | { type: "lastgames"; args: string }
  | { type: "h2h"; args: string }
  | { type: "servers"; args: string }
  | { type: "maps"; args: string }
  | { type: "promote"; args: string };

export interface TextRouterConfig {
  textPrefix: string;
  shorthandEnabled: boolean;
}

const SHORTHAND_ARG_TOKEN_REGEX = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const CHANNEL_CONFIG_CACHE_TTL_MS = 60_000;
const CHANNEL_CONFIG_CACHE_MAX_SIZE = 5_000;

interface CachedChannelConfig {
  cfg: DiscordChannelConfig | null;
  expiresAtMs: number;
}

const channelConfigCache = new Map<string, CachedChannelConfig>();

export function invalidateChannelConfigCache(channelId?: string): void {
  if (channelId) {
    channelConfigCache.delete(channelId);
  } else {
    channelConfigCache.clear();
  }
}

async function getCachedChannelConfig(
  db: Database,
  channelId: string,
  nowMs: number = Date.now(),
): Promise<DiscordChannelConfig | null> {
  const cached = channelConfigCache.get(channelId);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.cfg;
  }

  const rows = await db
    .select()
    .from(discordChannelConfigs)
    .where(eq(discordChannelConfigs.channelId, channelId))
    .limit(1);

  const cfg = rows[0] ?? null;
  if (channelConfigCache.size >= CHANNEL_CONFIG_CACHE_MAX_SIZE) {
    const oldestKey = channelConfigCache.keys().next().value;
    if (oldestKey !== undefined) {
      channelConfigCache.delete(oldestKey);
    }
  }
  channelConfigCache.set(channelId, {
    cfg,
    expiresAtMs: nowMs + CHANNEL_CONFIG_CACHE_TTL_MS,
  });
  return cfg;
}

const SHORTHAND_SINGLE_GAMETYPE_TOKENS = new Set([
  "duel",
  "ranked",
  "ranked-duel",
  "ranked_duel",
  "rduel",
  "bomb",
  "ubomb",
  "uduel",
  "unranked-duel",
  "unranked_duel",
  "unranked-bomb",
  "unranked_bomb",
]);

function parseSingleCharShorthandArgs(rest: string): string | null {
  // Require NO whitespace immediately after '+' or '-' (avoids "- na is lagging", "+ eu anyone?")
  if (!rest || /^\s/.test(rest)) {
    return null;
  }
  const tokens = rest.trim().split(/\s+/);
  if (tokens.length === 0 || tokens.length > 4) {
    return null;
  }
  const first = tokens[0]!.toLowerCase();
  const second = tokens[1]?.toLowerCase();
  const isTwoWordUnranked =
    first === "unranked" && (second === "duel" || second === "bomb");
  const isTwoWordRanked = first === "ranked" && second === "duel";

  if (
    !SHORTHAND_SINGLE_GAMETYPE_TOKENS.has(first) &&
    !isTwoWordUnranked &&
    !isTwoWordRanked &&
    normalizeRegionSlug(first) === null
  ) {
    return null;
  }
  for (let i = 1; i < tokens.length; i++) {
    if (!SHORTHAND_ARG_TOKEN_REGEX.test(tokens[i]!)) {
      return null;
    }
  }
  return tokens.join(" ");
}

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
      const parsedArgs = parseSingleCharShorthandArgs(trimmed.slice(1));
      if (parsedArgs !== null) {
        return { type: "add", args: parsedArgs };
      }
    }
    if (trimmed.startsWith("-") && !trimmed.startsWith("--")) {
      const parsedArgs = parseSingleCharShorthandArgs(trimmed.slice(1));
      if (parsedArgs !== null) {
        return { type: "remove", args: parsedArgs };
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
    case "top":
      return { type: "top", args };
    case "stats":
      return { type: "stats", args };
    case "lastgame":
      return { type: "lastgame", args };
    case "lastgames":
      return { type: "lastgames", args };
    case "h2h":
      return { type: "h2h", args };
    case "servers":
      return { type: "servers", args };
    case "maps":
      return { type: "maps", args };
    case "promote":
      return { type: "promote", args };
    default:
      // Silently ignore unknown commands for PUBobot2 coexistence
      return null;
  }
}

export type ParseWhoTextArgsResult =
  | {
      ok: true;
      gametypeFilter: PickupGametype | null;
      regionFilter: string | null;
    }
  | {
      ok: false;
      error: string;
    };

export function parseWhoTextArgs(
  rawArgs: string,
  allowedGametypes: readonly PickupGametype[],
  allowedRegions: readonly string[] | null,
): ParseWhoTextArgsResult {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { ok: true, gametypeFilter: null, regionFilter: null };
  }

  const directRegion = normalizeRegionSlug(trimmed);
  if (directRegion) {
    return { ok: true, gametypeFilter: null, regionFilter: directRegion };
  }

  const parsedWho = parseQueueSpec(trimmed, {
    allowedGametypes,
    allowedRegions,
  });
  if (!parsedWho.ok) {
    if (
      parsedWho.code === "gametype_not_allowed" ||
      parsedWho.code === "region_not_allowed" ||
      parsedWho.code === "mappool_not_supported"
    ) {
      return { ok: false, error: parsedWho.error };
    }
    return {
      ok: false,
      error: `Unrecognized mode or region "${sanitizeEchoInput(trimmed, 32)}".`,
    };
  }

  // !who accepts mode and/or region filters only — reject arbitrary words treated as mappools
  if (parsedWho.spec.mappoolSlug !== null) {
    return {
      ok: false,
      error: `Unrecognized mode or region "${sanitizeEchoInput(trimmed, 32)}".`,
    };
  }

  const gametypeFilter = parsedWho.spec.gametype;
  let regionFilter: string | null = null;
  if (gametypeFilter === "duel") {
    const tokens = trimmed.toLowerCase().split(/\s+/);
    const maybeReg = tokens.find((t) => normalizeRegionSlug(t) !== null);
    regionFilter = maybeReg ? normalizeRegionSlug(maybeReg) : null;
  }

  return { ok: true, gametypeFilter, regionFilter };
}

export async function handleTextMessage(
  message: Message,
  ctx: BotRuntimeContext,
): Promise<void> {
  if (
    message.author.bot ||
    message.webhookId ||
    message.system ||
    !message.guildId
  ) {
    return;
  }

  const content = message.content?.trim();
  if (!content) {
    return;
  }

  let commandType: string | undefined;
  try {
    const cfg = await getCachedChannelConfig(ctx.db, message.channelId);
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
    commandType = parsed.type;

    const scopeLabel: "global" | "private" =
      cfg.queueScope === "private" ? "private" : "global";
    const discordDisplayName = captureDiscordDisplayName({
      scopeLabel,
      username: message.author.username,
      globalName: message.author.globalName,
      memberDisplayName: message.member?.displayName ?? null,
    });

    if (parsed.type === "add") {
      const res = await executeJoinQueueAction(ctx, {
        discordUserId: message.author.id,
        guildId: message.guildId,
        channelId: message.channelId,
        rawQueueInput: parsed.args,
        discordDisplayName,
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
        discordDisplayName,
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
      const parsedWho = parseWhoTextArgs(
        parsed.args,
        chCtx.allowedGametypes,
        chCtx.allowedRegions,
      );
      if (!parsedWho.ok) {
        await message.reply({
          content: parsedWho.error,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const { gametypeFilter, regionFilter } = parsedWho;
      const snapshot = await loadScopeSnapshot(ctx.db, {
        poolScope: chCtx.poolScope,
        allowedGametypes: chCtx.allowedGametypes,
        gametypeFilter,
        regionFilter,
        allowedRegions: chCtx.allowedRegions,
        lockedMappool: chCtx.effectiveLockedMappool,
      });
      const showDuelMappoolLock = gametypeFilter
        ? gametypeFilter === "duel"
        : chCtx.allowedGametypes.includes("duel");
      const embed = buildWhoEmbed({
        scopeLabel: chCtx.scopeLabel,
        gametypeFilter,
        regionFilter,
        buckets: snapshot.buckets,
        activeMatches: snapshot.activeMatches,
        ...(showDuelMappoolLock
          ? {
              lockedMappool: chCtx.effectiveLockedMappool,
              lockedMappoolDisplayName: chCtx.lockedMappoolDisplayName,
              configuredLockedMappool: chCtx.configuredLockedMappool,
              lockedMappoolFallback: chCtx.lockedMappoolFallback,
            }
          : {}),
      });
      await message.reply({
        embeds: [embed],
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "expire") {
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
      return;
    }

    if (parsed.type === "top") {
      const tokens = parsed.args.split(/\s+/).filter(Boolean);
      const first = tokens[0];
      const second = tokens[1];
      let rawRegion: string | null = null;
      let rawMap: string | null = null;
      if (first) {
        if (normalizeRegionSlug(first)) {
          rawRegion = first;
          rawMap = second ?? null;
        } else {
          rawMap = first;
        }
      }
      const res = await executeTopAction(ctx, {
        discordUserId: message.author.id,
        guildId: message.guildId,
        rawRegion,
        rawMap,
      });
      await message.reply({
        content: res.content,
        embeds: res.embeds,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "stats") {
      const res = await executeStatsAction(ctx, {
        discordUserId: message.author.id,
        guildId: message.guildId,
        rawPlayer: parsed.args || null,
      });
      await message.reply({
        content: res.content,
        embeds: res.embeds,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "lastgame" || parsed.type === "lastgames") {
      const res = await executeLastGamesAction(ctx, {
        discordUserId: message.author.id,
        rawPlayer: parsed.args || null,
        count: parsed.type === "lastgame" ? 1 : 5,
      });
      await message.reply({
        content: res.content,
        embeds: res.embeds,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "h2h") {
      const tokens = parsed.args.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) {
        await message.reply({
          content: `Usage: \`${cfg.textPrefix}h2h <player1> [player2]\``,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }
      const res = await executeH2hAction(ctx, {
        discordUserId: message.author.id,
        rawPlayer1: tokens[0]!,
        rawPlayer2: tokens[1] ?? null,
      });
      await message.reply({
        content: res.content,
        embeds: res.embeds,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "servers") {
      const res = await executeServersAction(ctx, {
        rawRegion: parsed.args || null,
      });
      await message.reply({
        content: res.content,
        embeds: res.embeds,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "maps") {
      const res = await executeMapsAction(ctx, {
        rawPool: parsed.args || null,
      });
      await message.reply({
        content: res.content,
        embeds: res.embeds,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parsed.type === "promote") {
      const res = await executePromoteAction(ctx, {
        discordUserId: message.author.id,
        guildId: message.guildId,
        channelId: message.channelId,
        rawQueueInput: parsed.args,
      });
      await message.reply({
        content: res.content,
        embeds: res.embeds,
        allowedMentions: res.allowedMentions ?? NO_MENTIONS,
      });
    }
  } catch (err: unknown) {
    ctx.logger.error("text_command_handler_error", {
      channelId: message.channelId,
      command: commandType ?? "lookup",
      error: serializeError(err),
    });
  }
}
