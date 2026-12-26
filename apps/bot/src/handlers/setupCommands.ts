import { eq } from "drizzle-orm";
import {
  MessageFlags,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
} from "discord.js";
import { discordChannelConfigs, discordServerConfigs } from "@warfork-ranked/db";
import {
  ENABLED_REGIONS,
  escapeDiscordMarkdown,
  getRegionLabel,
  isEnabledRegion,
  normalizeRegionSlug,
  type EnabledRegionSlug,
} from "@warfork-ranked/shared";
import { NO_MENTIONS } from "../services/embeds.js";
import { loadCandidateDuelMaps } from "../services/pickupEngine.js";
import type { BotRuntimeContext } from "./context.js";
import { invalidateChannelConfigCache } from "./textRouter.js";

function hasChannelAdminPermission(
  interaction: ChatInputCommandInteraction,
): boolean {
  const perms = interaction.memberPermissions;
  if (!perms) {
    return false;
  }
  return (
    perms.has(PermissionFlagsBits.ManageGuild) ||
    perms.has(PermissionFlagsBits.ManageChannels) ||
    perms.has(PermissionFlagsBits.Administrator)
  );
}

function hasGuildAdminPermission(
  interaction: ChatInputCommandInteraction,
): boolean {
  const perms = interaction.memberPermissions;
  if (!perms) {
    return false;
  }
  return (
    perms.has(PermissionFlagsBits.ManageGuild) ||
    perms.has(PermissionFlagsBits.Administrator)
  );
}

function parseRegionsList(
  raw: string,
  allowOff: boolean,
):
  | { ok: true; regions: EnabledRegionSlug[] | null }
  | { ok: false; error: string } {
  const trimmed = raw.trim().toLowerCase();
  if (allowOff && (trimmed === "off" || trimmed === "none")) {
    return { ok: true, regions: [] };
  }
  if (trimmed === "all" || trimmed === "*") {
    return { ok: true, regions: null };
  }

  const tokens = trimmed
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return {
      ok: false,
      error: `Provide at least one region (${ENABLED_REGIONS.join(", ")}) or "all".`,
    };
  }

  const result: EnabledRegionSlug[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const normalized = normalizeRegionSlug(token);
    if (!normalized || !isEnabledRegion(normalized)) {
      return {
        ok: false,
        error: `Region "${token}" is not an enabled region. Enabled regions: ${ENABLED_REGIONS.join(", ")}.`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return { ok: true, regions: result };
}

export async function handleSetupCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: "`/setup` can only be used inside a Discord server.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (!hasChannelAdminPermission(interaction)) {
    await interaction.reply({
      content:
        "You need the **Manage Server** or **Manage Channels** permission to run `/setup`.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const sub = interaction.options.getSubcommand(true);

  if (sub === "promote-role") {
    if (!hasGuildAdminPermission(interaction)) {
      await interaction.reply({
        content:
          "You need the **Manage Server** permission to configure the guild-wide `/promote` role.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const role = interaction.options.getRole("role", true);
    const cooldownMinutes =
      interaction.options.getInteger("cooldown_minutes") ?? 15;

    if (role.id === interaction.guildId) {
      await interaction.reply({
        content:
          "Cannot configure `@everyone` as the `/promote` role. Please choose a dedicated pickup role.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if ("managed" in role && role.managed) {
      await interaction.reply({
        content:
          "Cannot configure a bot/integration-managed role as the `/promote` role. Please choose a regular pickup role.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if ("mentionable" in role && !role.mentionable) {
      await interaction.reply({
        content:
          "That role is not mentionable. Enable **Allow anyone to @mention this role** or pick a mentionable pickup role.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const cooldownSec = Math.min(3600, Math.max(300, cooldownMinutes * 60));
    const now = new Date();

    await ctx.db
      .insert(discordServerConfigs)
      .values({
        discordServerId: interaction.guildId,
        promoteRoleId: role.id,
        promoteCooldownSec: cooldownSec,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: discordServerConfigs.discordServerId,
        set: {
          promoteRoleId: role.id,
          promoteCooldownSec: cooldownSec,
          updatedAt: now,
        },
      });

    await interaction.editReply({
      content: `✅ Configured \`/promote\` role to <@&${role.id}> with a **${Math.round(cooldownSec / 60)}-minute** cooldown.`,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (sub === "channel") {
    const mode = interaction.options.getString("mode", true) as
      | "pickup"
      | "feed"
      | "both";
    const scope = interaction.options.getString("scope") as
      | "global"
      | "private"
      | null;
    const regionsRaw = interaction.options.getString("regions");
    const mappoolRaw = interaction.options.getString("mappool");
    const textCommands = interaction.options.getBoolean("text_commands");
    const prefixRaw = interaction.options.getString("prefix");
    const shorthand = interaction.options.getBoolean("shorthand");
    const stickyPanel = interaction.options.getBoolean("sticky_panel");

    let allowedRegions: EnabledRegionSlug[] | null | undefined = undefined;
    if (regionsRaw !== null) {
      const parsed = parseRegionsList(regionsRaw, false);
      if (!parsed.ok) {
        await interaction.editReply({
          content: parsed.error,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }
      allowedRegions = parsed.regions;
    }

    let lockedMappool: string | null | undefined = undefined;
    let lockedMappoolDisplay: string | null = null;
    if (mappoolRaw !== null) {
      const normalizedPool = mappoolRaw.trim().toLowerCase();
      if (
        normalizedPool === "" ||
        normalizedPool === "any" ||
        normalizedPool === "all" ||
        normalizedPool === "none" ||
        normalizedPool === "*"
      ) {
        lockedMappool = null;
      } else if (normalizedPool === "default") {
        lockedMappool = "default";
        lockedMappoolDisplay = "default (Warfork Ranked Active Duel Pool)";
      } else {
        const candidate = await loadCandidateDuelMaps(ctx.db, normalizedPool);
        if (candidate.mappoolNotFound || candidate.maps.length === 0) {
          await interaction.editReply({
            content: `Mappool \`${escapeDiscordMarkdown(normalizedPool)}\` was not found or has no active Duel maps. Use \`any\`, \`default\`, or an active cup/custom mappool slug.`,
            allowedMentions: NO_MENTIONS,
          });
          return;
        }
        lockedMappool = normalizedPool;
        lockedMappoolDisplay = `\`${normalizedPool}\` (${escapeDiscordMarkdown(candidate.displayName ?? normalizedPool)})`;
      }
    }

    let textPrefix: string | undefined = undefined;
    if (prefixRaw !== null) {
      const trimmed = prefixRaw.trim();
      if (trimmed.length === 0 || trimmed.length > 8 || /\s/.test(trimmed)) {
        await interaction.editReply({
          content: "Text prefix must be 1-8 non-whitespace characters.",
          allowedMentions: NO_MENTIONS,
        });
        return;
      }
      textPrefix = trimmed;
    }

    const existingRows = await ctx.db
      .select()
      .from(discordChannelConfigs)
      .where(eq(discordChannelConfigs.channelId, interaction.channelId))
      .limit(1);
    const existing = existingRows[0];

    const finalScope = scope ?? (existing?.queueScope === "private" ? "private" : "global");
    const finalAllowedRegions =
      allowedRegions !== undefined
        ? allowedRegions
        : (existing?.allowedRegions ?? null);
    const finalLockedMappool =
      lockedMappool !== undefined
        ? lockedMappool
        : (existing?.lockedMappool ?? null);
    const finalTextCommands =
      textCommands ?? existing?.textCommandsEnabled ?? false;
    const finalPrefix = textPrefix ?? existing?.textPrefix ?? "!";
    const finalShorthand = shorthand ?? existing?.shorthandEnabled ?? true;
    const finalStickyPanel =
      stickyPanel ??
      (mode === "feed" ? false : (existing?.stickyPanelEnabled ?? true));

    const now = new Date();
    await ctx.db
      .insert(discordChannelConfigs)
      .values({
        channelId: interaction.channelId,
        discordServerId: interaction.guildId,
        mode,
        queueScope: finalScope,
        allowedRegions: finalAllowedRegions,
        lockedMappool: finalLockedMappool,
        textCommandsEnabled: finalTextCommands,
        textPrefix: finalPrefix,
        shorthandEnabled: finalShorthand,
        stickyPanelEnabled: finalStickyPanel,
        feedRegions: existing?.feedRegions ?? [],
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: discordChannelConfigs.channelId,
        set: {
          discordServerId: interaction.guildId,
          mode,
          queueScope: finalScope,
          allowedRegions: finalAllowedRegions,
          lockedMappool: finalLockedMappool,
          textCommandsEnabled: finalTextCommands,
          textPrefix: finalPrefix,
          shorthandEnabled: finalShorthand,
          stickyPanelEnabled: finalStickyPanel,
          updatedAt: now,
        },
      });

    invalidateChannelConfigCache(interaction.channelId);

    if (finalStickyPanel && (mode === "pickup" || mode === "both")) {
      await ctx.stickyPanels.refreshChannelPanel(interaction.channelId);
    }

    const mappoolSummary =
      finalLockedMappool === null
        ? "Unlocked (Default + all active cup/custom pools)"
        : finalLockedMappool === "default"
          ? "Locked to **default** (Warfork Ranked Active Duel Pool)"
          : `Locked to ${lockedMappoolDisplay ?? `\`${escapeDiscordMarkdown(finalLockedMappool)}\``}`;

    await interaction.editReply({
      content: [
        "✅ Updated channel configuration for this channel:",
        `• Mode: **${mode}**`,
        `• Queue Scope: **${finalScope}**`,
        `• Allowed Regions: **${
          finalAllowedRegions && finalAllowedRegions.length > 0
            ? finalAllowedRegions.map((r) => getRegionLabel(r)).join(", ")
            : "All enabled"
        }**`,
        `• Mappool Lock: ${mappoolSummary}`,
        `• Text Commands: **${finalTextCommands ? `Enabled (prefix \`${finalPrefix}\`, shorthand ${finalShorthand ? "on" : "off"})` : "Disabled (PUBobot2-safe)"}**`,
        `• Live Sticky Queue Panel: **${finalStickyPanel ? "Enabled" : "Disabled"}**`,
      ].join("\n"),
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (sub === "feed") {
    const regionsRaw = interaction.options.getString("regions", true);
    const parsed = parseRegionsList(regionsRaw, true);
    if (!parsed.ok) {
      await interaction.editReply({
        content: parsed.error,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const feedRegions: string[] =
      parsed.regions === null ? [...ENABLED_REGIONS] : parsed.regions;
    const existingRows = await ctx.db
      .select()
      .from(discordChannelConfigs)
      .where(eq(discordChannelConfigs.channelId, interaction.channelId))
      .limit(1);
    const existing = existingRows[0];

    let nextMode: "pickup" | "feed" | "both";
    if (feedRegions.length === 0) {
      nextMode = existing?.mode === "both" ? "pickup" : "feed";
    } else if (!existing) {
      nextMode = "feed";
    } else if (existing.mode === "pickup" || existing.mode === "both") {
      nextMode = "both";
    } else {
      nextMode = "feed";
    }

    const now = new Date();
    await ctx.db
      .insert(discordChannelConfigs)
      .values({
        channelId: interaction.channelId,
        discordServerId: interaction.guildId,
        mode: nextMode,
        queueScope: existing?.queueScope ?? "global",
        allowedRegions: existing?.allowedRegions ?? null,
        textCommandsEnabled: existing?.textCommandsEnabled ?? false,
        textPrefix: existing?.textPrefix ?? "!",
        shorthandEnabled: existing?.shorthandEnabled ?? true,
        stickyPanelEnabled: existing?.stickyPanelEnabled ?? false,
        feedRegions,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: discordChannelConfigs.channelId,
        set: {
          mode: nextMode,
          feedRegions,
          updatedAt: now,
        },
      });

    invalidateChannelConfigCache(interaction.channelId);

    await interaction.editReply({
      content:
        feedRegions.length === 0
          ? "✅ Disabled Ranked Match Feed delivery for this channel."
          : `✅ Subscribed this channel to Ranked Match Feeds for: **${feedRegions.map((r) => getRegionLabel(r)).join(", ")}** (channel mode: \`${nextMode}\`).`,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (sub === "panel-refresh") {
    const res = await ctx.stickyPanels.refreshChannelPanel(
      interaction.channelId,
      { forceRepost: true },
    );
    if (!res.ok) {
      await interaction.editReply({
        content:
          res.error ??
          "Sticky panel is not enabled in this channel. Run `/setup channel mode:pickup sticky_panel:true` first.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await interaction.editReply({
      content: "✅ Reposted the Live Sticky Queue Panel in this channel.",
      allowedMentions: NO_MENTIONS,
    });
  }
}
