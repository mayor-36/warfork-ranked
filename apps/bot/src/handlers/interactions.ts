import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  MessageFlags,
  type AutocompleteInteraction,
  type Interaction,
} from "discord.js";
import {
  competitions,
  cupMatches,
  maps,
  pickupCommunityServers,
  pickupMappools,
  pickupMatches,
} from "@warfork-ranked/db";
import {
  competitionSlugSchema,
  ENABLED_REGIONS,
  getRegionLabel,
  isUnrankedGametype,
} from "@warfork-ranked/shared";
import { serializeError } from "../logger.js";
import { formatQueueLabel, NO_MENTIONS } from "../services/embeds.js";
import {
  loadActivePickupMappools,
  resolveChannelContext,
} from "../services/pickupEngine.js";
import { resolveDiscordStaffActor } from "../services/playerContext.js";
import {
  handleH2hCommand,
  handleLastGamesCommand,
  handleMapsCommand,
  handlePromoteCommand,
  handleServersCommand,
  handleStatsCommand,
  handleTopCommand,
} from "./communityCommands.js";
import type { BotRuntimeContext } from "./context.js";
import {
  authorizeCupProvision,
  handleCupButtonInteraction,
  handleCupCommand,
  handleCupSelectMenuInteraction,
} from "./cupCommands.js";
import {
  handleLinkCommand,
  handleUnlinkCommand,
  handleWhoamiCommand,
} from "./linkCommands.js";
import {
  handleAddCommand,
  handleAutoReadyCommand,
  handleCancelCommand,
  handleExpireCommand,
  handlePickupButtonInteraction,
  handleRemoveCommand,
  handleWhoCommand,
} from "./pickupCommands.js";
import { handleSetupCommand } from "./setupCommands.js";
import {
  handleMappoolCommand,
  handlePickupServerCommand,
  handlePickupStaffCommand,
} from "./staffCommands.js";

const PICKUP_AUTOCOMPLETE_COMMANDS = new Set([
  "add",
  "remove",
  "who",
  "promote",
]);

async function handleAutocomplete(
  interaction: AutocompleteInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const focused = interaction.options.getFocused(true);
  const query = String(focused.value ?? "").trim().toLowerCase();

  if (focused.name === "region") {
    const selectedGametype =
      typeof interaction.options.getString === "function"
        ? interaction.options.getString("gametype")
        : null;
    if (selectedGametype && isUnrankedGametype(selectedGametype)) {
      await interaction.respond([]);
      return;
    }

    let regions: readonly string[] = ENABLED_REGIONS;
    if (interaction.guildId) {
      const chCtx = await resolveChannelContext(
        ctx.db,
        interaction.guildId,
        interaction.channelId,
      );
      if (
        PICKUP_AUTOCOMPLETE_COMMANDS.has(interaction.commandName) &&
        !chCtx.allowedGametypes.includes("duel")
      ) {
        await interaction.respond([]);
        return;
      }
      if (chCtx.allowedRegions && chCtx.allowedRegions.length > 0) {
        regions = chCtx.allowedRegions;
      }
    }

    const choices = regions
      .map((r) => ({
        name: `${getRegionLabel(r)} (${r})`,
        value: r,
      }))
      .filter(
        (c) =>
          query.length === 0 ||
          c.name.toLowerCase().includes(query) ||
          c.value.toLowerCase().includes(query),
      )
      .slice(0, 25);

    await interaction.respond(choices);
    return;
  }

  if (focused.name === "mappool") {
    const { pools } = await loadActivePickupMappools(ctx.db);
    const allChoices = [
      {
        name: "any — Allow Default + all active cup/custom mappools",
        value: "any",
      },
      {
        name: "default — Warfork Ranked Active Duel Pool only",
        value: "default",
      },
      ...pools.map((p) => ({
        name: `${p.slug} — ${p.displayName}${p.source === "competition" ? " (live cup)" : ""}`.slice(
          0,
          100,
        ),
        value: p.slug,
      })),
    ];

    const choices = allChoices
      .filter(
        (c) =>
          query.length === 0 ||
          c.name.toLowerCase().includes(query) ||
          c.value.toLowerCase().includes(query),
      )
      .slice(0, 25);

    await interaction.respond(choices);
    return;
  }

  if (focused.name === "pool") {
    const selectedGametype =
      typeof interaction.options.getString === "function"
        ? interaction.options.getString("gametype")
        : null;
    if (selectedGametype && isUnrankedGametype(selectedGametype)) {
      await interaction.respond([]);
      return;
    }

    const { pools } = await loadActivePickupMappools(ctx.db);
    const defaultOption = {
      name: "default — Warfork Ranked Active Duel Pool",
      value: "default",
    };

    let lockedMappool: string | null = null;
    if (interaction.guildId && interaction.commandName !== "maps") {
      const chCtx = await resolveChannelContext(
        ctx.db,
        interaction.guildId,
        interaction.channelId,
      );
      if (
        PICKUP_AUTOCOMPLETE_COMMANDS.has(interaction.commandName) &&
        !chCtx.allowedGametypes.includes("duel")
      ) {
        await interaction.respond([]);
        return;
      }
      lockedMappool = chCtx.effectiveLockedMappool;
    }

    let candidateChoices: Array<{ name: string; value: string }>;
    if (lockedMappool === "default") {
      candidateChoices = [defaultOption];
    } else if (lockedMappool !== null) {
      const matched = pools.find((p) => p.slug === lockedMappool);
      candidateChoices = matched
        ? [
            {
              name: `${matched.slug} — ${matched.displayName}${matched.source === "competition" ? " (live cup)" : ""}`.slice(
                0,
                100,
              ),
              value: matched.slug,
            },
          ]
        : [defaultOption];
    } else {
      candidateChoices = [
        defaultOption,
        ...pools.map((p) => ({
          name: `${p.slug} — ${p.displayName}${p.source === "competition" ? " (live cup)" : ""}`.slice(
            0,
            100,
          ),
          value: p.slug,
        })),
      ];
    }

    const choices = candidateChoices
      .filter(
        (c) =>
          query.length === 0 ||
          c.name.toLowerCase().includes(query) ||
          c.value.toLowerCase().includes(query),
      )
      .slice(0, 25);

    await interaction.respond(choices);
    return;
  }

  if (focused.name === "slug") {
    const auth = await resolveDiscordStaffActor(
      ctx.db,
      interaction.user.id,
      ctx.env.adminOwnerSteamIds,
      "maps:write",
    );
    if (!auth.ok) {
      await interaction.respond([]);
      return;
    }
    const rows = await ctx.db
      .select({
        slug: pickupMappools.slug,
        displayName: pickupMappools.displayName,
        isActive: pickupMappools.isActive,
      })
      .from(pickupMappools)
      .where(eq(pickupMappools.gametype, "duel"))
      .orderBy(asc(pickupMappools.slug));

    const choices = rows
      .filter(
        (r) =>
          query.length === 0 ||
          r.slug.toLowerCase().includes(query) ||
          r.displayName.toLowerCase().includes(query),
      )
      .slice(0, 25)
      .map((r) => ({
        name: `${r.slug} — ${r.displayName}${r.isActive ? "" : " (inactive)"}`.slice(
          0,
          100,
        ),
        value: r.slug,
      }));

    await interaction.respond(choices);
    return;
  }

  if (focused.name === "map") {
    const rows = await ctx.db
      .select({
        slug: maps.slug,
        displayName: maps.displayName,
      })
      .from(maps)
      .where(and(eq(maps.isActive, true), sql`'duel' = ANY(${maps.gametypes})`))
      .orderBy(asc(maps.slug));

    const allOptions = [
      { name: "All Maps (Overall)", value: "all" },
      ...rows.map((r) => ({
        name: `${r.displayName} (${r.slug})`.slice(0, 100),
        value: r.slug,
      })),
    ];

    const choices = allOptions
      .filter(
        (c) =>
          query.length === 0 ||
          c.name.toLowerCase().includes(query) ||
          c.value.toLowerCase().includes(query),
      )
      .slice(0, 25);

    await interaction.respond(choices);
    return;
  }

  if (focused.name === "pickup_id") {
    const auth = await resolveDiscordStaffActor(
      ctx.db,
      interaction.user.id,
      ctx.env.adminOwnerSteamIds,
      "matches:moderate",
    );
    if (!auth.ok) {
      await interaction.respond([]);
      return;
    }

    const rows = await ctx.db
      .select({
        id: pickupMatches.id,
        gametype: pickupMatches.gametype,
        region: pickupMatches.region,
        mappoolSlug: pickupMatches.mappoolSlug,
        status: pickupMatches.status,
      })
      .from(pickupMatches)
      .where(inArray(pickupMatches.status, ["check_in", "active"]))
      .orderBy(desc(pickupMatches.id))
      .limit(25);

    const choices = rows
      .filter(
        (r) =>
          query.length === 0 ||
          String(r.id).includes(query) ||
          r.region.includes(query) ||
          r.gametype.includes(query),
      )
      .map((r) => ({
        name: `#${r.id} — ${formatQueueLabel(r.region, r.mappoolSlug, r.gametype)} (${r.status})`.slice(
          0,
          100,
        ),
        value: r.id,
      }));

    await interaction.respond(choices);
    return;
  }

  if (focused.name === "id" && interaction.commandName === "pickup-server") {
    const auth = await resolveDiscordStaffActor(
      ctx.db,
      interaction.user.id,
      ctx.env.adminOwnerSteamIds,
      "servers:manage",
    );
    if (!auth.ok) {
      await interaction.respond([]);
      return;
    }

    const rows = await ctx.db
      .select({
        id: pickupCommunityServers.id,
        gametype: pickupCommunityServers.gametype,
        host: pickupCommunityServers.host,
        udpPort: pickupCommunityServers.udpPort,
        locationLabel: pickupCommunityServers.locationLabel,
        isActive: pickupCommunityServers.isActive,
      })
      .from(pickupCommunityServers)
      .orderBy(
        asc(pickupCommunityServers.gametype),
        asc(pickupCommunityServers.sortOrder),
        asc(pickupCommunityServers.id),
      )
      .limit(50);

    const choices = rows
      .filter(
        (r) =>
          query.length === 0 ||
          String(r.id).includes(query) ||
          r.gametype.toLowerCase().includes(query) ||
          r.locationLabel.toLowerCase().includes(query) ||
          r.host.includes(query),
      )
      .slice(0, 25)
      .map((r) => ({
        name: `#${r.id} [${r.gametype}] ${r.locationLabel} — ${r.host}:${r.udpPort}${r.isActive ? "" : " (inactive)"}`.slice(
          0,
          100,
        ),
        value: r.id,
      }));

    await interaction.respond(choices);
    return;
  }

  if (focused.name === "cup") {
    const sub = interaction.options.getSubcommand(false);
    const allowedStatuses =
      sub === "checkin"
        ? ["check_in"]
        : sub === "provision" || sub === "veto-reset"
          ? ["in_progress"]
          : sub === "join" || sub === "leave"
            ? ["registration", "check_in", "check_in_closed"]
            : [
                "registration",
                "check_in",
                "check_in_closed",
                "ceremonial_dm",
                "in_progress",
                "completed",
                "cancelled",
              ];

    const rows = await ctx.db
      .select({
        slug: competitions.slug,
        title: competitions.title,
        status: competitions.status,
      })
      .from(competitions)
      .where(
        and(
          eq(competitions.type, "cup"),
          inArray(competitions.status, allowedStatuses),
        ),
      )
      .orderBy(asc(competitions.startsAt))
      .limit(50);

    const choices = rows
      .filter(
        (r) =>
          query.length === 0 ||
          r.slug.toLowerCase().includes(query) ||
          r.title.toLowerCase().includes(query),
      )
      .slice(0, 25)
      .map((r) => ({
        name: `${r.slug} — ${r.title} (${r.status})`.slice(0, 100),
        value: r.slug,
      }));

    await interaction.respond(choices);
    return;
  }

  if (focused.name === "match_key" && interaction.commandName === "cup") {
    const rawSlug = interaction.options.getString("cup") ?? "";
    const parsedSlug = competitionSlugSchema.safeParse(rawSlug);
    if (!parsedSlug.success) {
      await interaction.respond([]);
      return;
    }

    const compRows = await ctx.db
      .select({
        id: competitions.id,
        type: competitions.type,
        createdBySteamId: competitions.createdBySteamId,
      })
      .from(competitions)
      .where(eq(competitions.slug, parsedSlug.data))
      .limit(1);
    const comp = compRows[0];
    if (!comp || comp.type !== "cup") {
      await interaction.respond([]);
      return;
    }

    const auth = await authorizeCupProvision(ctx.db, {
      discordUserId: interaction.user.id,
      competition: comp,
      ownerSteamIds: ctx.env.adminOwnerSteamIds,
    });
    if (!auth.ok) {
      await interaction.respond([]);
      return;
    }

    const rows = await ctx.db
      .select({
        matchKey: cupMatches.matchKey,
        stageLabel: cupMatches.stageLabel,
        status: cupMatches.status,
      })
      .from(cupMatches)
      .where(
        and(
          eq(cupMatches.competitionId, comp.id),
          inArray(cupMatches.status, ["ready", "in_progress"]),
        ),
      )
      .orderBy(asc(cupMatches.roundNumber), asc(cupMatches.matchOrder))
      .limit(25);

    const choices = rows
      .filter(
        (r) =>
          query.length === 0 ||
          r.matchKey.toLowerCase().includes(query) ||
          r.stageLabel.toLowerCase().includes(query),
      )
      .map((r) => ({
        name: `${r.matchKey} — ${r.stageLabel} (${r.status})`.slice(0, 100),
        value: r.matchKey,
      }));

    await interaction.respond(choices);
    return;
  }

  await interaction.respond([]);
}

export async function handleInteraction(
  interaction: Interaction,
  ctx: BotRuntimeContext,
): Promise<void> {
  try {
    if (interaction.isAutocomplete()) {
      await handleAutocomplete(interaction, ctx);
      return;
    }

    if (interaction.isButton()) {
      if (
        interaction.customId.startsWith("wfr:cup:") ||
        interaction.customId.startsWith("cup_")
      ) {
        await handleCupButtonInteraction(interaction, ctx);
        return;
      }
      await handlePickupButtonInteraction(interaction, ctx);
      return;
    }

    if (
      typeof interaction.isStringSelectMenu === "function" &&
      interaction.isStringSelectMenu()
    ) {
      if (interaction.customId.startsWith("cup_veto_select:")) {
        await handleCupSelectMenuInteraction(interaction, ctx);
        return;
      }
      return;
    }

    if (!interaction.isChatInputCommand()) {
      return;
    }

    switch (interaction.commandName) {
      case "link":
        await handleLinkCommand(interaction, ctx);
        return;
      case "unlink":
        await handleUnlinkCommand(interaction, ctx);
        return;
      case "whoami":
        await handleWhoamiCommand(interaction, ctx);
        return;
      case "add":
        await handleAddCommand(interaction, ctx);
        return;
      case "remove":
        await handleRemoveCommand(interaction, ctx);
        return;
      case "who":
        await handleWhoCommand(interaction, ctx);
        return;
      case "expire":
        await handleExpireCommand(interaction, ctx);
        return;
      case "auto_ready":
        await handleAutoReadyCommand(interaction, ctx);
        return;
      case "cancel":
        await handleCancelCommand(interaction, ctx);
        return;
      case "promote":
        await handlePromoteCommand(interaction, ctx);
        return;
      case "top":
        await handleTopCommand(interaction, ctx);
        return;
      case "stats":
        await handleStatsCommand(interaction, ctx);
        return;
      case "lastgames":
        await handleLastGamesCommand(interaction, ctx);
        return;
      case "h2h":
        await handleH2hCommand(interaction, ctx);
        return;
      case "servers":
        await handleServersCommand(interaction, ctx);
        return;
      case "maps":
        await handleMapsCommand(interaction, ctx);
        return;
      case "setup":
        await handleSetupCommand(interaction, ctx);
        return;
      case "mappool":
        await handleMappoolCommand(interaction, ctx);
        return;
      case "pickup":
        await handlePickupStaffCommand(interaction, ctx);
        return;
      case "pickup-server":
        await handlePickupServerCommand(interaction, ctx);
        return;
      case "cup":
        await handleCupCommand(interaction, ctx);
        return;
      default:
        return;
    }
  } catch (err: unknown) {
    ctx.logger.error("interaction_handler_error", {
      interactionType: interaction.type,
      commandName: interaction.isChatInputCommand()
        ? interaction.commandName
        : undefined,
      customId: interaction.isButton() ? interaction.customId : undefined,
      error: serializeError(err),
    });

    if (interaction.isRepliable()) {
      const payload = {
        content: "Something went wrong while processing that action. Please try again.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      } as const;
      try {
        if (
          interaction.deferred &&
          !interaction.replied &&
          !interaction.ephemeral
        ) {
          await interaction.deleteReply().catch(() => {});
          await interaction.followUp(payload);
        } else if (interaction.deferred || interaction.replied) {
          await interaction.editReply({
            content: payload.content,
            allowedMentions: NO_MENTIONS,
          });
        } else {
          await interaction.reply(payload);
        }
      } catch {
        // Ignore expired interaction token
      }
    }
  }
}
