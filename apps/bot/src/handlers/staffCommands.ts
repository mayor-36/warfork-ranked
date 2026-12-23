import { asc, eq, sql } from "drizzle-orm";
import {
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
} from "discord.js";
import { maps, pickupMappools, pickupQueueEntries } from "@warfork-ranked/db";
import {
  escapeDiscordMarkdown,
  pickupMappoolUpsertSchema,
} from "@warfork-ranked/shared";
import { writeBotAuditLog } from "../audit.js";
import { buildMatchEndedEdit, NO_MENTIONS } from "../services/embeds.js";
import { forceCancelPickup } from "../services/pickupEngine.js";
import { resolveDiscordStaffActor } from "../services/playerContext.js";
import { updateOriginMessages } from "../services/sweeper.js";
import type { BotRuntimeContext } from "./context.js";

function parseMapSlugInput(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

async function getActiveDuelMapSlugSet(
  ctx: BotRuntimeContext,
): Promise<Set<string>> {
  const rows = await ctx.db
    .select({ slug: maps.slug })
    .from(maps)
    .where(sql`${maps.isActive} = true AND 'duel' = ANY(${maps.gametypes})`);
  return new Set(rows.map((r) => r.slug.toLowerCase()));
}

export async function handleMappoolCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const auth = await resolveDiscordStaffActor(
    ctx.db,
    interaction.user.id,
    ctx.env.adminOwnerSteamIds,
    "maps:write",
  );
  if (!auth.ok) {
    await interaction.reply({
      content: auth.error,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const sub = interaction.options.getSubcommand(true);

  if (sub === "list") {
    const rows = await ctx.db
      .select()
      .from(pickupMappools)
      .orderBy(asc(pickupMappools.slug));

    if (rows.length === 0) {
      await interaction.reply({
        content: "No global pickup mappools are configured yet.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const embed = new EmbedBuilder()
      .setColor(0x3b82f6)
      .setTitle("Global Pickup Mappools")
      .setDescription(
        rows
          .map(
            (r) =>
              `• \`${r.slug}\` — **${escapeDiscordMarkdown(r.displayName)}** (${
                r.isActive ? "active" : "inactive"
              }, ${r.mapSlugs.length} maps): ${r.mapSlugs
                .map((m) => `\`${m}\``)
                .join(", ")}`,
          )
          .join("\n")
          .slice(0, 4000),
      )
      .setTimestamp();

    await interaction.reply({
      embeds: [embed],
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (sub === "create") {
    const slug = interaction.options.getString("slug", true);
    const displayName = interaction.options.getString("display_name", true);
    const mapsRaw = interaction.options.getString("maps", true);
    const isActive = interaction.options.getBoolean("active") ?? true;

    const validation = pickupMappoolUpsertSchema.safeParse({
      slug,
      displayName,
      gametype: "duel",
      mapSlugs: parseMapSlugInput(mapsRaw),
      isActive,
    });

    if (!validation.success) {
      await interaction.reply({
        content: `Invalid mappool configuration: ${validation.error.issues[0]?.message ?? "validation failed"}`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const parsed = validation.data;
    const activeDuelSet = await getActiveDuelMapSlugSet(ctx);
    const invalidSlugs = parsed.mapSlugs.filter((s) => !activeDuelSet.has(s));
    if (invalidSlugs.length > 0) {
      await interaction.reply({
        content: `Unregistered or inactive Duel map(s): ${invalidSlugs.map((s) => `\`${s}\``).join(", ")}.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const existing = await ctx.db
      .select({ id: pickupMappools.id })
      .from(pickupMappools)
      .where(eq(pickupMappools.slug, parsed.slug))
      .limit(1);
    if (existing.length > 0) {
      await interaction.reply({
        content: `Mappool \`${parsed.slug}\` already exists. Use \`/mappool edit\` instead.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const now = new Date();
    await ctx.db.insert(pickupMappools).values({
      slug: parsed.slug,
      displayName: parsed.displayName,
      gametype: parsed.gametype,
      mapSlugs: parsed.mapSlugs,
      isActive: parsed.isActive,
      createdBySteamId: auth.steamId,
      updatedBySteamId: auth.steamId,
      createdAt: now,
      updatedAt: now,
    });

    await writeBotAuditLog(ctx.db, {
      actorSteamId: auth.steamId,
      actorRole: auth.role,
      action: "mappool.create",
      targetType: "pickup_mappool",
      targetId: parsed.slug,
      payload: {
        ...parsed,
        source: "discord",
        discordUserId: interaction.user.id,
      },
    });

    await ctx.stickyPanels.scheduleRefreshForScopes(["global"]);

    await interaction.reply({
      content: `✅ Created global mappool \`${parsed.slug}\` (**${escapeDiscordMarkdown(parsed.displayName)}**, ${parsed.mapSlugs.length} maps).`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (sub === "edit") {
    const slug = interaction.options.getString("slug", true).trim().toLowerCase();
    const displayNameOpt = interaction.options.getString("display_name");
    const mapsOpt = interaction.options.getString("maps");
    const activeOpt = interaction.options.getBoolean("active");

    const existingRows = await ctx.db
      .select()
      .from(pickupMappools)
      .where(eq(pickupMappools.slug, slug))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      await interaction.reply({
        content: `Mappool \`${slug}\` not found.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const validation = pickupMappoolUpsertSchema.safeParse({
      slug: existing.slug,
      displayName: displayNameOpt ?? existing.displayName,
      gametype: existing.gametype,
      mapSlugs: mapsOpt !== null ? parseMapSlugInput(mapsOpt) : existing.mapSlugs,
      isActive: activeOpt ?? existing.isActive,
    });

    if (!validation.success) {
      await interaction.reply({
        content: `Invalid mappool configuration: ${validation.error.issues[0]?.message ?? "validation failed"}`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const parsed = validation.data;
    const activeDuelSet = await getActiveDuelMapSlugSet(ctx);
    const invalidSlugs = parsed.mapSlugs.filter((s) => !activeDuelSet.has(s));
    if (invalidSlugs.length > 0) {
      await interaction.reply({
        content: `Unregistered or inactive Duel map(s): ${invalidSlugs.map((s) => `\`${s}\``).join(", ")}.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await ctx.db
      .update(pickupMappools)
      .set({
        displayName: parsed.displayName,
        mapSlugs: parsed.mapSlugs,
        isActive: parsed.isActive,
        updatedBySteamId: auth.steamId,
        updatedAt: new Date(),
      })
      .where(eq(pickupMappools.slug, existing.slug));

    await writeBotAuditLog(ctx.db, {
      actorSteamId: auth.steamId,
      actorRole: auth.role,
      action: "mappool.update",
      targetType: "pickup_mappool",
      targetId: parsed.slug,
      payload: {
        ...parsed,
        source: "discord",
        discordUserId: interaction.user.id,
      },
    });

    await ctx.stickyPanels.scheduleRefreshForScopes(["global"]);

    await interaction.reply({
      content: `✅ Updated mappool \`${parsed.slug}\` (**${escapeDiscordMarkdown(parsed.displayName)}**, ${parsed.isActive ? "active" : "inactive"}, ${parsed.mapSlugs.length} maps).`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (sub === "delete") {
    const slug = interaction.options.getString("slug", true).trim().toLowerCase();

    const deleted = await ctx.db.transaction(async (tx) => {
      const removedPools = await tx
        .delete(pickupMappools)
        .where(eq(pickupMappools.slug, slug))
        .returning({ slug: pickupMappools.slug });

      if (removedPools.length === 0) {
        return null;
      }

      const removedEntries = await tx
        .delete(pickupQueueEntries)
        .where(eq(pickupQueueEntries.mappoolSlug, slug))
        .returning({ poolScope: pickupQueueEntries.poolScope });

      await writeBotAuditLog(tx, {
        actorSteamId: auth.steamId,
        actorRole: auth.role,
        action: "mappool.delete",
        targetType: "pickup_mappool",
        targetId: slug,
        payload: {
          slug,
          clearedQueueEntries: removedEntries.length,
          source: "discord",
          discordUserId: interaction.user.id,
        },
      });

      return {
        affectedScopes: Array.from(
          new Set(["global", ...removedEntries.map((r) => r.poolScope)]),
        ),
      };
    });

    if (!deleted) {
      await interaction.reply({
        content: `Mappool \`${slug}\` not found.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await ctx.stickyPanels.scheduleRefreshForScopes(deleted.affectedScopes);

    await interaction.reply({
      content: `✅ Deleted mappool \`${slug}\`.`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
  }
}

export async function handlePickupStaffCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const sub = interaction.options.getSubcommand(true);
  if (sub !== "force-cancel") {
    return;
  }

  const auth = await resolveDiscordStaffActor(
    ctx.db,
    interaction.user.id,
    ctx.env.adminOwnerSteamIds,
    "matches:moderate",
  );
  if (!auth.ok) {
    await interaction.reply({
      content: auth.error,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const pickupId = interaction.options.getInteger("pickup_id", true);
  const reason = interaction.options.getString("reason")?.trim() || null;

  const res = await forceCancelPickup(ctx.db, {
    pickupId,
    actorSteamId: auth.steamId,
    actorRole: auth.role,
    reason,
    discordUserId: interaction.user.id,
    discordServerId: interaction.guildId,
  });

  if (!res.ok) {
    await interaction.reply({
      content:
        res.code === "not_found"
          ? `Pickup **#${pickupId}** was not found.`
          : `Pickup **#${pickupId}** is already finished or cancelled.`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const detail = reason
    ? `Cancelled by Warfork Ranked staff. Reason: ${escapeDiscordMarkdown(reason)}`
    : "Cancelled by Warfork Ranked staff.";

  await updateOriginMessages(
    ctx.client,
    res.pickup.originChannelsJson,
    buildMatchEndedEdit({
      pickup: res.pickup,
      headline: "Cancelled by Staff",
      detail,
    }),
    `🛑 **Pickup #${res.pickup.id}** was force-cancelled by staff.${reason ? ` (${escapeDiscordMarkdown(reason)})` : ""}`,
    res.players.map((p) => p.discordUserId),
  );

  await ctx.stickyPanels.scheduleRefreshForScopes([res.pickup.poolScope]);

  await interaction.reply({
    content: `✅ Force-cancelled Pickup **#${res.pickup.id}** and logged the action to the admin audit log.`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: NO_MENTIONS,
  });
}
