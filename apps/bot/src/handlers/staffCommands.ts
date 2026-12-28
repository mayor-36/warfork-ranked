import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
} from "discord.js";
import {
  competitions,
  maps,
  pickupCommunityServers,
  pickupMappools,
  pickupQueueEntries,
} from "@warfork-ranked/db";
import {
  ACTIVE_COMPETITION_MAPPOOL_STATUSES,
  escapeDiscordMarkdown,
  pickupCommunityServerUpsertSchema,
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

export function buildMappoolListEmbed(
  defaultDuelMaps: ReadonlyArray<{ slug: string; displayName: string }>,
  customPools: ReadonlyArray<{
    slug: string;
    displayName: string;
    isActive: boolean;
    mapSlugs: readonly string[];
  }>,
  liveCupPools: ReadonlyArray<{
    slug: string;
    displayName: string;
    mapSlugs: readonly string[];
  }> = [],
): EmbedBuilder {
  const defaultSection = [
    `**Default — Warfork Ranked Active Duel Pool (${defaultDuelMaps.length} maps)**`,
    defaultDuelMaps.length > 0
      ? [
          defaultDuelMaps.map((m) => `\`${m.slug}\``).join(", "),
          "_Used automatically whenever no custom pool is selected. Managed via /admin/maps._",
        ].join("\n")
      : "_No active Duel maps configured._",
  ].join("\n");

  const liveCupSection = [
    `**Active Live Cup Mappools (${liveCupPools.length})**`,
    liveCupPools.length > 0
      ? liveCupPools
          .map(
            (c) =>
              `• \`${c.slug}\` — **${escapeDiscordMarkdown(c.displayName)}** (auto-synced, ${c.mapSlugs.length} maps): ${c.mapSlugs
                .map((m) => `\`${m}\``)
                .join(", ")}`,
          )
          .join("\n")
      : "_No open or live Duel cups right now. Active cup mappools appear here automatically._",
  ].join("\n");

  const customSection = [
    `**Custom Pickup Mappools (${customPools.length})**`,
    customPools.length > 0
      ? customPools
          .map(
            (r) =>
              `• \`${r.slug}\` — **${escapeDiscordMarkdown(r.displayName)}** (${
                r.isActive ? "active" : "inactive"
              }, ${r.mapSlugs.length} maps): ${r.mapSlugs
                .map((m) => `\`${m}\``)
                .join(", ")}`,
          )
          .join("\n")
      : "_No custom pickup mappools configured yet. Use `/mappool create` or `/admin/maps` to add one._",
  ].join("\n");

  return new EmbedBuilder()
    .setColor(0x3b82f6)
    .setTitle("Pickup Mappools")
    .setDescription(
      `${defaultSection}\n\n${liveCupSection}\n\n${customSection}`.slice(
        0,
        4096,
      ),
    )
    .setTimestamp();
}

export async function handleMappoolCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const auth = await resolveDiscordStaffActor(
    ctx.db,
    interaction.user.id,
    ctx.env.adminOwnerSteamIds,
    "maps:write",
  );
  if (!auth.ok) {
    await interaction.editReply({
      content: auth.error,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const sub = interaction.options.getSubcommand(true);

  if (sub === "list") {
    const [defaultDuelMaps, liveCups, rows] = await Promise.all([
      ctx.db
        .select({
          slug: maps.slug,
          displayName: maps.displayName,
        })
        .from(maps)
        .where(sql`${maps.isActive} = true AND 'duel' = ANY(${maps.gametypes})`)
        .orderBy(asc(maps.slug)),
      ctx.db
        .select({
          slug: competitions.slug,
          title: competitions.title,
          mappoolSlugs: competitions.mappoolSlugs,
        })
        .from(competitions)
        .where(
          and(
            eq(competitions.gametype, "duel"),
            inArray(competitions.status, [...ACTIVE_COMPETITION_MAPPOOL_STATUSES]),
          ),
        )
        .orderBy(asc(competitions.slug)),
      ctx.db
        .select()
        .from(pickupMappools)
        .orderBy(asc(pickupMappools.slug)),
    ]);

    const activeSlugSet = new Set(
      defaultDuelMaps.map((m) => m.slug.toLowerCase()),
    );
    const liveCupPools = liveCups
      .map((c) => ({
        slug: c.slug,
        displayName: c.title,
        mapSlugs: c.mappoolSlugs.filter((s) =>
          activeSlugSet.has(s.toLowerCase()),
        ),
      }))
      .filter((c) => c.mapSlugs.length > 0);

    const embed = buildMappoolListEmbed(defaultDuelMaps, rows, liveCupPools);

    await interaction.editReply({
      embeds: [embed],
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
      await interaction.editReply({
        content: `Invalid mappool configuration: ${validation.error.issues[0]?.message ?? "validation failed"}`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const parsed = validation.data;
    const activeDuelSet = await getActiveDuelMapSlugSet(ctx);
    const invalidSlugs = parsed.mapSlugs.filter((s) => !activeDuelSet.has(s));
    if (invalidSlugs.length > 0) {
      await interaction.editReply({
        content: `Unregistered or inactive Duel map(s): ${invalidSlugs.map((s) => `\`${s}\``).join(", ")}.`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    let created: { duplicate: true } | { duplicate: false };
    try {
      created = await ctx.db.transaction(async (tx) => {
        const existing = await tx
          .select({ id: pickupMappools.id })
          .from(pickupMappools)
          .where(eq(pickupMappools.slug, parsed.slug))
          .limit(1);
        if (existing.length > 0) {
          return { duplicate: true as const };
        }

        const now = new Date();
        await tx.insert(pickupMappools).values({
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

        await writeBotAuditLog(tx, {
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

        return { duplicate: false as const };
      });
    } catch (err: unknown) {
      const rec = err as { code?: unknown; cause?: { code?: unknown } };
      if (rec?.code === "23505" || rec?.cause?.code === "23505") {
        created = { duplicate: true };
      } else {
        throw err;
      }
    }

    if (created.duplicate) {
      await interaction.editReply({
        content: `Mappool \`${parsed.slug}\` already exists. Use \`/mappool edit\` instead.`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await ctx.stickyPanels.scheduleRefreshAll();

    await interaction.editReply({
      content: `✅ Created global mappool \`${parsed.slug}\` (**${escapeDiscordMarkdown(parsed.displayName)}**, ${parsed.mapSlugs.length} maps).`,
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
      await interaction.editReply({
        content: `Mappool \`${escapeDiscordMarkdown(slug)}\` not found.`,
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
      await interaction.editReply({
        content: `Invalid mappool configuration: ${validation.error.issues[0]?.message ?? "validation failed"}`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const parsed = validation.data;
    const activeDuelSet = await getActiveDuelMapSlugSet(ctx);
    const invalidSlugs = parsed.mapSlugs.filter((s) => !activeDuelSet.has(s));
    if (invalidSlugs.length > 0) {
      await interaction.editReply({
        content: `Unregistered or inactive Duel map(s): ${invalidSlugs.map((s) => `\`${s}\``).join(", ")}.`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await ctx.db.transaction(async (tx) => {
      await tx
        .update(pickupMappools)
        .set({
          displayName: parsed.displayName,
          mapSlugs: parsed.mapSlugs,
          isActive: parsed.isActive,
          updatedBySteamId: auth.steamId,
          updatedAt: new Date(),
        })
        .where(eq(pickupMappools.slug, existing.slug));

      await writeBotAuditLog(tx, {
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
    });

    await ctx.stickyPanels.scheduleRefreshAll();

    await interaction.editReply({
      content: `✅ Updated mappool \`${parsed.slug}\` (**${escapeDiscordMarkdown(parsed.displayName)}**, ${parsed.isActive ? "active" : "inactive"}, ${parsed.mapSlugs.length} maps).`,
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

      const activeCompUsingSlug = await tx
        .select({ id: competitions.id })
        .from(competitions)
        .where(
          and(
            eq(competitions.slug, slug),
            eq(competitions.gametype, "duel"),
            inArray(
              competitions.status,
              [...ACTIVE_COMPETITION_MAPPOOL_STATUSES],
            ),
          ),
        )
        .limit(1);

      const removedEntries =
        activeCompUsingSlug.length > 0
          ? []
          : await tx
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
      await interaction.editReply({
        content: `Mappool \`${escapeDiscordMarkdown(slug)}\` not found.`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await ctx.stickyPanels.scheduleRefreshAll();

    await interaction.editReply({
      content: `✅ Deleted mappool \`${slug}\`.`,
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

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const auth = await resolveDiscordStaffActor(
    ctx.db,
    interaction.user.id,
    ctx.env.adminOwnerSteamIds,
    "matches:moderate",
  );
  if (!auth.ok) {
    await interaction.editReply({
      content: auth.error,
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
    await interaction.editReply({
      content:
        res.code === "not_found"
          ? `Pickup **#${pickupId}** was not found.`
          : `Pickup **#${pickupId}** is already finished or cancelled.`,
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

  await interaction.editReply({
    content: `✅ Force-cancelled Pickup **#${res.pickup.id}** and logged the action to the admin audit log.`,
    allowedMentions: NO_MENTIONS,
  });
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const rec = err as { code?: unknown; cause?: { code?: unknown } };
  return rec.code === "23505" || rec.cause?.code === "23505";
}

export async function handlePickupServerCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const auth = await resolveDiscordStaffActor(
    ctx.db,
    interaction.user.id,
    ctx.env.adminOwnerSteamIds,
    "servers:manage",
  );
  if (!auth.ok) {
    await interaction.editReply({
      content: auth.error,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const sub = interaction.options.getSubcommand(true);

  if (sub === "list") {
    const modeFilter = interaction.options.getString("mode");
    const rows = modeFilter
      ? await ctx.db
          .select()
          .from(pickupCommunityServers)
          .where(eq(pickupCommunityServers.gametype, modeFilter))
          .orderBy(
            asc(pickupCommunityServers.gametype),
            asc(pickupCommunityServers.sortOrder),
            asc(pickupCommunityServers.id),
          )
      : await ctx.db
          .select()
          .from(pickupCommunityServers)
          .orderBy(
            asc(pickupCommunityServers.gametype),
            asc(pickupCommunityServers.sortOrder),
            asc(pickupCommunityServers.id),
          );

    if (rows.length === 0) {
      await interaction.editReply({
        content: modeFilter
          ? `No community servers configured for \`${escapeDiscordMarkdown(modeFilter)}\`.`
          : "No community servers configured yet. Use `/pickup-server add` to add one.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const lines = rows.map((r) => {
      const status = r.isActive ? "active" : "inactive";
      const pw = r.password ? ` · pw: \`${r.password}\`` : " · open";
      return `• **#${r.id}** [\`${r.gametype}\`] **${escapeDiscordMarkdown(r.locationLabel)}** — \`${r.host}:${r.udpPort}\`${pw} (order ${r.sortOrder}, ${status})`;
    });

    const visibleLines: string[] = [];
    let descLen = 0;
    for (const line of lines) {
      const added = visibleLines.length > 0 ? line.length + 1 : line.length;
      if (descLen + added > 4000) {
        break;
      }
      visibleLines.push(line);
      descLen += added;
    }
    const omitted = lines.length - visibleLines.length;
    const description =
      omitted > 0
        ? `${visibleLines.join("\n")}\n_… and ${omitted} more server(s)_`
        : visibleLines.join("\n");

    const embed = new EmbedBuilder()
      .setColor(0x3b82f6)
      .setTitle(
        modeFilter
          ? `Community Pickup Servers (${modeFilter})`
          : "Community Pickup Servers",
      )
      .setDescription(description)
      .setFooter({ text: `${rows.length} server(s)` })
      .setTimestamp();

    await interaction.editReply({
      embeds: [embed],
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (sub === "add") {
    const gametype = interaction.options.getString("mode", true);
    const host = interaction.options.getString("host", true);
    const udpPort = interaction.options.getInteger("port", true);
    const locationLabel = interaction.options.getString("location", true);
    const passwordRaw = interaction.options.getString("password");
    const sortOrder = interaction.options.getInteger("sort_order") ?? 0;

    const validation = pickupCommunityServerUpsertSchema.safeParse({
      gametype,
      host,
      udpPort,
      locationLabel,
      password:
        passwordRaw !== null && passwordRaw.trim().length > 0
          ? passwordRaw.trim()
          : null,
      sortOrder,
      isActive: true,
    });

    if (!validation.success) {
      await interaction.editReply({
        content: `Invalid community server configuration: ${validation.error.issues[0]?.message ?? "validation failed"}`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const parsed = validation.data;
    try {
      const inserted = await ctx.db.transaction(async (tx) => {
        const now = new Date();
        const [row] = await tx
          .insert(pickupCommunityServers)
          .values({
            gametype: parsed.gametype,
            host: parsed.host,
            udpPort: parsed.udpPort,
            locationLabel: parsed.locationLabel,
            password: parsed.password,
            sortOrder: parsed.sortOrder,
            isActive: parsed.isActive,
            createdBySteamId: auth.steamId,
            updatedBySteamId: auth.steamId,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        await writeBotAuditLog(tx, {
          actorSteamId: auth.steamId,
          actorRole: auth.role,
          action: "pickup_server.create",
          targetType: "pickup_community_server",
          targetId: String(row!.id),
          payload: {
            id: row!.id,
            gametype: parsed.gametype,
            host: parsed.host,
            udpPort: parsed.udpPort,
            locationLabel: parsed.locationLabel,
            hasPassword: Boolean(parsed.password),
            sortOrder: parsed.sortOrder,
            isActive: parsed.isActive,
            source: "discord",
            discordUserId: interaction.user.id,
          },
        });

        return row!;
      });

      await interaction.editReply({
        content: `✅ Added community server **#${inserted.id}** [\`${inserted.gametype}\`] **${escapeDiscordMarkdown(inserted.locationLabel)}** (\`${inserted.host}:${inserted.udpPort}\`).`,
        allowedMentions: NO_MENTIONS,
      });
    } catch (err: unknown) {
      if (isPgUniqueViolation(err)) {
        await interaction.editReply({
          content: `A community server at \`${parsed.host}:${parsed.udpPort}\` already exists for \`${parsed.gametype}\`. Use \`/pickup-server edit\` instead.`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }
      throw err;
    }
    return;
  }

  if (sub === "edit") {
    const id = interaction.options.getInteger("id", true);
    const hostOpt = interaction.options.getString("host");
    const portOpt = interaction.options.getInteger("port");
    const locationOpt = interaction.options.getString("location");
    const passwordOpt = interaction.options.getString("password");
    const clearPassword = interaction.options.getBoolean("clear_password") ?? false;
    const sortOrderOpt = interaction.options.getInteger("sort_order");
    const activeOpt = interaction.options.getBoolean("active");

    const existingRows = await ctx.db
      .select()
      .from(pickupCommunityServers)
      .where(eq(pickupCommunityServers.id, id))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      await interaction.editReply({
        content: `Community server **#${id}** was not found.`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const nextPassword = clearPassword
      ? null
      : passwordOpt !== null
        ? passwordOpt.trim()
        : existing.password;

    const validation = pickupCommunityServerUpsertSchema.safeParse({
      gametype: existing.gametype,
      host: hostOpt ?? existing.host,
      udpPort: portOpt ?? existing.udpPort,
      locationLabel: locationOpt ?? existing.locationLabel,
      password: nextPassword,
      sortOrder: sortOrderOpt ?? existing.sortOrder,
      isActive: activeOpt ?? existing.isActive,
    });

    if (!validation.success) {
      await interaction.editReply({
        content: `Invalid community server configuration: ${validation.error.issues[0]?.message ?? "validation failed"}`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const parsed = validation.data;
    try {
      await ctx.db.transaction(async (tx) => {
        await tx
          .update(pickupCommunityServers)
          .set({
            host: parsed.host,
            udpPort: parsed.udpPort,
            locationLabel: parsed.locationLabel,
            password: parsed.password,
            sortOrder: parsed.sortOrder,
            isActive: parsed.isActive,
            updatedBySteamId: auth.steamId,
            updatedAt: new Date(),
          })
          .where(eq(pickupCommunityServers.id, id));

        await writeBotAuditLog(tx, {
          actorSteamId: auth.steamId,
          actorRole: auth.role,
          action: "pickup_server.update",
          targetType: "pickup_community_server",
          targetId: String(id),
          payload: {
            id,
            gametype: parsed.gametype,
            host: parsed.host,
            udpPort: parsed.udpPort,
            locationLabel: parsed.locationLabel,
            hasPassword: Boolean(parsed.password),
            sortOrder: parsed.sortOrder,
            isActive: parsed.isActive,
            source: "discord",
            discordUserId: interaction.user.id,
          },
        });
      });

      await interaction.editReply({
        content: `✅ Updated community server **#${id}** [\`${parsed.gametype}\`] **${escapeDiscordMarkdown(parsed.locationLabel)}** (\`${parsed.host}:${parsed.udpPort}\`, ${parsed.isActive ? "active" : "inactive"}).`,
        allowedMentions: NO_MENTIONS,
      });
    } catch (err: unknown) {
      if (isPgUniqueViolation(err)) {
        await interaction.editReply({
          content: `Another community server at \`${parsed.host}:${parsed.udpPort}\` already exists for \`${parsed.gametype}\`.`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }
      throw err;
    }
    return;
  }

  if (sub === "remove") {
    const id = interaction.options.getInteger("id", true);

    const deleted = await ctx.db.transaction(async (tx) => {
      const removed = await tx
        .delete(pickupCommunityServers)
        .where(eq(pickupCommunityServers.id, id))
        .returning();

      const row = removed[0];
      if (!row) {
        return null;
      }

      await writeBotAuditLog(tx, {
        actorSteamId: auth.steamId,
        actorRole: auth.role,
        action: "pickup_server.delete",
        targetType: "pickup_community_server",
        targetId: String(row.id),
        payload: {
          id: row.id,
          gametype: row.gametype,
          host: row.host,
          udpPort: row.udpPort,
          locationLabel: row.locationLabel,
          hasPassword: Boolean(row.password),
          source: "discord",
          discordUserId: interaction.user.id,
        },
      });

      return row;
    });

    if (!deleted) {
      await interaction.editReply({
        content: `Community server **#${id}** was not found.`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await interaction.editReply({
      content: `✅ Removed community server **#${deleted.id}** [\`${deleted.gametype}\`] **${escapeDiscordMarkdown(deleted.locationLabel)}** (\`${deleted.host}:${deleted.udpPort}\`).`,
      allowedMentions: NO_MENTIONS,
    });
  }
}
