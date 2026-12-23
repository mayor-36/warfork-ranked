import { and, eq, inArray } from "drizzle-orm";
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
  playerProfiles,
  playerRatings,
  redeemDiscordLinkToken,
  unlinkDiscordAccountByDiscordId,
} from "@warfork-ranked/db";
import {
  ENABLED_REGIONS,
  escapeDiscordMarkdown,
  formatRatingBadge,
  getRegionLabel,
} from "@warfork-ranked/shared";
import { formatQueueLabel, NO_MENTIONS } from "../services/embeds.js";
import {
  DEFAULT_EXPIRE_MINUTES,
  removeFromQueue,
} from "../services/pickupEngine.js";
import {
  BANNED_PLAYER_NOTICE,
  resolvePlayerContexts,
} from "../services/playerContext.js";
import type { BotRuntimeContext } from "./context.js";

export async function handleLinkCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const rawCode = interaction.options.getString("code", true);

  const result = await redeemDiscordLinkToken(ctx.db, {
    rawCode,
    discordUserId: interaction.user.id,
    discordUsername: interaction.user.username,
  });

  if (!result.ok) {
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

    await interaction.reply({
      content: messages[result.reason],
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const contexts = await resolvePlayerContexts(ctx.db, [result.steamId], {
    region: ENABLED_REGIONS[0],
    discordUsernames: new Map([[result.steamId, interaction.user.username]]),
  });
  const playerCtx = contexts.get(result.steamId);
  const name = playerCtx?.escapedDisplayName ?? escapeDiscordMarkdown(interaction.user.username);
  const ratingBadge = playerCtx?.regionalBadge ?? "Unranked";

  await interaction.reply({
    content: [
      `✅ Linked your Discord account to **${name}** (\`${result.steamId}\`).`,
      `Current ${getRegionLabel(ENABLED_REGIONS[0])} Duel rating: **${ratingBadge}**`,
      "You can now join pickup queues with `/add` or the Live Sticky Queue Panel!",
    ].join("\n"),
    flags: MessageFlags.Ephemeral,
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleUnlinkCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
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
    await interaction.reply({
      content: `You are currently in Pickup **#${activeMatchRows[0].pickupMatchId}**. Finish or \`/cancel\` that match before unlinking.`,
      flags: MessageFlags.Ephemeral,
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
    await interaction.reply({
      content: "Your Discord account is not currently linked to any Steam account.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.reply({
    content: `✅ Unlinked Steam account \`${unlinkedSteamId}\` from your Discord account.${
      removedQueue.removedCount > 0
        ? ` Also removed you from ${removedQueue.removedCount} active queue(s).`
        : ""
    }`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleWhoamiCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const linkRows = await ctx.db
    .select()
    .from(discordLinks)
    .where(eq(discordLinks.discordUserId, interaction.user.id))
    .limit(1);

  const link = linkRows[0];
  if (!link) {
    await interaction.reply({
      content: [
        "Your Discord account is not linked to a Warfork Ranked Steam account yet.",
        `1. Sign in at ${ctx.env.publicSiteUrl}/profile`,
        "2. Generate a verification code (`WFR-XXXX-XXXX`)",
        "3. Run `/link code:<WFR-XXXX-XXXX>` here.",
      ].join("\n"),
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const [contexts, ratingRows, profileRows, prefRows, queueRows] =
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
      ctx.db
        .select({ defaultRegion: playerProfiles.defaultRegion })
        .from(playerProfiles)
        .where(eq(playerProfiles.steamId, link.steamId))
        .limit(1),
      ctx.db
        .select()
        .from(pickupUserPrefs)
        .where(eq(pickupUserPrefs.discordUserId, interaction.user.id))
        .limit(1),
      ctx.db
        .select()
        .from(pickupQueueEntries)
        .where(eq(pickupQueueEntries.discordUserId, interaction.user.id)),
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
  const defaultRegion = profileRows[0]?.defaultRegion;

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
          `Default Region: **${defaultRegion ? getRegionLabel(defaultRegion) : "Server/Global default"}**`,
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
                .map((q) => `• ${formatQueueLabel(q.region, q.mappoolSlug)}`)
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

  await interaction.reply({
    embeds: [embed],
    flags: MessageFlags.Ephemeral,
    allowedMentions: NO_MENTIONS,
  });
}
