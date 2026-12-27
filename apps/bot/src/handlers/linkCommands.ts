import { and, eq, gt, inArray } from "drizzle-orm";
import {
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
} from "discord.js";
import {
  discordLinks,
  pickupMatches,
  pickupMatchPlayers,
  pickupQueueEntries,
  pickupUserPrefs,
  playerRatings,
  redeemDiscordLinkToken,
  unlinkDiscordAccountByDiscordId,
} from "@warfork-ranked/db";
import {
  DEFAULT_REGION,
  ENABLED_REGIONS,
  escapeDiscordMarkdown,
  formatRatingBadge,
  getRegionLabel,
  isEnabledRegion,
} from "@warfork-ranked/shared";
import { formatQueueLabel, NO_MENTIONS } from "../services/embeds.js";
import {
  DEFAULT_EXPIRE_MINUTES,
  removeFromQueue,
} from "../services/pickupEngine.js";
import {
  BANNED_PLAYER_NOTICE,
  resolvePlayerContexts,
  resolvePlayerRegionPreferences,
} from "../services/playerContext.js";
import type { BotRuntimeContext } from "./context.js";

const LINK_RATE_LIMIT_MAX_FAILURES = 5;
const LINK_RATE_LIMIT_WINDOW_MS = 10 * 60_000;
const linkFailureTimestamps = new Map<string, number[]>();

export function checkLinkRateLimit(
  discordUserId: string,
  nowMs: number = Date.now(),
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const cutoff = nowMs - LINK_RATE_LIMIT_WINDOW_MS;
  const recent = (linkFailureTimestamps.get(discordUserId) ?? []).filter(
    (ts) => ts > cutoff,
  );
  if (recent.length === 0) {
    linkFailureTimestamps.delete(discordUserId);
    return { allowed: true };
  }
  linkFailureTimestamps.set(discordUserId, recent);
  if (recent.length >= LINK_RATE_LIMIT_MAX_FAILURES) {
    const oldest = recent[0]!;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + LINK_RATE_LIMIT_WINDOW_MS - nowMs) / 1000),
    );
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true };
}

export function recordLinkFailure(
  discordUserId: string,
  nowMs: number = Date.now(),
): void {
  const cutoff = nowMs - LINK_RATE_LIMIT_WINDOW_MS;
  const recent = (linkFailureTimestamps.get(discordUserId) ?? []).filter(
    (ts) => ts > cutoff,
  );
  recent.push(nowMs);
  if (linkFailureTimestamps.size > 5_000) {
    const oldestKey = linkFailureTimestamps.keys().next().value;
    if (oldestKey !== undefined) {
      linkFailureTimestamps.delete(oldestKey);
    }
  }
  linkFailureTimestamps.set(discordUserId, recent);
}

export function clearLinkFailures(discordUserId: string): void {
  linkFailureTimestamps.delete(discordUserId);
}

export function resetLinkRateLimitForTests(): void {
  linkFailureTimestamps.clear();
}

export async function handleLinkCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const limit = checkLinkRateLimit(interaction.user.id);
  if (!limit.allowed) {
    await interaction.editReply({
      content: `⏳ Too many failed \`/link\` attempts. Please wait **${Math.ceil(limit.retryAfterSec / 60)} minute(s)** before trying again.`,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const rawCode = interaction.options.getString("code", true);

  const result = await redeemDiscordLinkToken(ctx.db, {
    rawCode,
    discordUserId: interaction.user.id,
    discordUsername: interaction.user.username,
  });

  if (!result.ok) {
    recordLinkFailure(interaction.user.id);
    const messages: Record<typeof result.reason, string> = {
      invalid_discord_id: "Could not validate your Discord user ID.",
      invalid_code:
        "Invalid code format. Expected `WFR-XXXX-XXXX` (copy it from your Warfork Ranked profile).",
      not_found: `Verification code not found. Generate a fresh code at ${ctx.env.publicSiteUrl}/profile.`,
      already_used: `That verification code has already been used. Generate a new one at ${ctx.env.publicSiteUrl}/profile.`,
      expired: `That verification code has expired. Generate a fresh one at ${ctx.env.publicSiteUrl}/profile.`,
      banned: BANNED_PLAYER_NOTICE,
      steam_already_linked:
        "That Steam account is already linked to another Discord account. Unlink it first from `/profile` or `/unlink`.",
      discord_already_linked:
        "Your Discord account is already linked to a Steam account. Run `/unlink` first if you want to switch.",
    };

    await interaction.editReply({
      content: messages[result.reason],
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  clearLinkFailures(interaction.user.id);

  const regionPrefs = await resolvePlayerRegionPreferences(
    ctx.db,
    result.steamId,
  );
  const displayRegion =
    (regionPrefs.playerDefaultRegion &&
    isEnabledRegion(regionPrefs.playerDefaultRegion)
      ? regionPrefs.playerDefaultRegion
      : null) ??
    regionPrefs.playerMostPlayedRegions.find((r) => isEnabledRegion(r)) ??
    DEFAULT_REGION;

  const contexts = await resolvePlayerContexts(ctx.db, [result.steamId], {
    region: displayRegion,
    discordUsernames: new Map([[result.steamId, interaction.user.username]]),
  });
  const playerCtx = contexts.get(result.steamId);
  const name = playerCtx?.escapedDisplayName ?? escapeDiscordMarkdown(interaction.user.username);
  const ratingBadge = playerCtx?.regionalBadge ?? "Unranked";

  await interaction.editReply({
    content: [
      `✅ Linked your Discord account to **${name}** (\`${result.steamId}\`).`,
      `Current ${getRegionLabel(displayRegion)} Duel rating: **${ratingBadge}**`,
      "You can now join pickup queues with `/add` or the Live Sticky Queue Panel!",
    ].join("\n"),
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleUnlinkCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const activeMatchRows = await ctx.db
    .select({ pickupMatchId: pickupMatchPlayers.pickupMatchId })
    .from(pickupMatchPlayers)
    .innerJoin(
      pickupMatches,
      eq(pickupMatchPlayers.pickupMatchId, pickupMatches.id),
    )
    .where(
      and(
        eq(pickupMatchPlayers.discordUserId, interaction.user.id),
        inArray(pickupMatches.status, ["check_in", "active"]),
      ),
    )
    .limit(1);

  if (activeMatchRows[0]) {
    await interaction.editReply({
      content: `You are currently in Pickup **#${activeMatchRows[0].pickupMatchId}**. Finish or \`/cancel\` that match before unlinking.`,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const removedQueue = await removeFromQueue(ctx.db, {
    discordUserId: interaction.user.id,
  });

  const unlinkedSteamId = await unlinkDiscordAccountByDiscordId(
    ctx.db,
    interaction.user.id,
  );

  if (removedQueue.affectedScopes.length > 0) {
    await ctx.stickyPanels.scheduleRefreshForScopes(removedQueue.affectedScopes);
  }

  if (!unlinkedSteamId) {
    await interaction.editReply({
      content: "Your Discord account is not currently linked to any Steam account.",
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.editReply({
    content: `✅ Unlinked Steam account \`${unlinkedSteamId}\` from your Discord account.${
      removedQueue.removedCount > 0
        ? ` Also removed you from ${removedQueue.removedCount} active queue(s).`
        : ""
    }`,
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleWhoamiCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const linkRows = await ctx.db
    .select()
    .from(discordLinks)
    .where(eq(discordLinks.discordUserId, interaction.user.id))
    .limit(1);

  const link = linkRows[0];
  if (!link) {
    await interaction.editReply({
      content: [
        "Your Discord account is not linked to a Warfork Ranked Steam account yet.",
        `1. Sign in at ${ctx.env.publicSiteUrl}/profile`,
        "2. Generate a verification code (`WFR-XXXX-XXXX`)",
        "3. Run `/link code:<WFR-XXXX-XXXX>` here.",
      ].join("\n"),
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const [contexts, ratingRows, regionPrefs, prefRows, queueRows] =
    await Promise.all([
      resolvePlayerContexts(ctx.db, [link.steamId], {
        discordUsernames: new Map([[link.steamId, link.discordUsername]]),
      }),
      ctx.db
        .select({
          region: playerRatings.region,
          displayRating: playerRatings.displayRating,
          isProvisional: playerRatings.isProvisional,
          matchesPlayed: playerRatings.matchesPlayed,
        })
        .from(playerRatings)
        .where(
          and(
            eq(playerRatings.steamId, link.steamId),
            eq(playerRatings.gametype, "duel"),
            eq(playerRatings.seasonId, "all-time"),
            eq(playerRatings.mapName, "all"),
          ),
        ),
      resolvePlayerRegionPreferences(ctx.db, link.steamId),
      ctx.db
        .select()
        .from(pickupUserPrefs)
        .where(eq(pickupUserPrefs.discordUserId, interaction.user.id))
        .limit(1),
      ctx.db
        .select()
        .from(pickupQueueEntries)
        .where(
          and(
            eq(pickupQueueEntries.discordUserId, interaction.user.id),
            gt(pickupQueueEntries.expiresAt, new Date()),
          ),
        ),
    ]);

  const playerCtx = contexts.get(link.steamId);
  const ratingByRegion = new Map(ratingRows.map((r) => [r.region, r]));
  const ratingLines = ENABLED_REGIONS.map((region) => {
    const row = ratingByRegion.get(region);
    const badge = formatRatingBadge(
      row?.displayRating ?? null,
      row?.isProvisional ?? null,
    );
    return `• **${getRegionLabel(region)}:** ${badge}${
      row ? ` (${row.matchesPlayed} matches)` : ""
    }`;
  });

  const pref = prefRows[0];
  const defaultRegion = regionPrefs.playerDefaultRegion;
  const mostPlayedRegion = regionPrefs.playerMostPlayedRegions[0] ?? null;
  const defaultRegionLabel = defaultRegion
    ? getRegionLabel(defaultRegion)
    : mostPlayedRegion
      ? `${getRegionLabel(mostPlayedRegion)} (most played)`
      : "Server/Global default";

  const embed = new EmbedBuilder()
    .setColor(0x3b82f6)
    .setTitle("Warfork Ranked Account")
    .addFields(
      {
        name: "Player",
        value: `**${playerCtx?.escapedDisplayName ?? "Player"}** (\`${link.steamId}\`)`,
        inline: false,
      },
      {
        name: "Duel Ratings",
        value: ratingLines.join("\n"),
        inline: false,
      },
      {
        name: "Pickup Preferences",
        value: [
          `Default Region: **${defaultRegionLabel}**`,
          `Auto-Ready: **${pref?.autoReady ? "Enabled" : "Disabled"}**`,
          `Queue Expiry: **${pref?.expireMinutes ?? DEFAULT_EXPIRE_MINUTES} min**`,
        ].join("\n"),
        inline: false,
      },
      {
        name: "Active Queues",
        value:
          queueRows.length > 0
            ? queueRows
                .map(
                  (q) =>
                    `• ${formatQueueLabel(q.region, q.mappoolSlug, q.gametype)}`,
                )
                .join("\n")
            : "_Not currently queued._",
        inline: false,
      },
      {
        name: "Profile",
        value: `${ctx.env.publicSiteUrl}/players/${link.steamId}`,
        inline: false,
      },
    )
    .setTimestamp();

  await interaction.editReply({
    embeds: [embed],
    allowedMentions: NO_MENTIONS,
  });
}
