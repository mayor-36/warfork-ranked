import { randomInt } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ThreadAutoArchiveDuration,
  type ButtonInteraction,
  type MessageCreateOptions,
  type MessageEditOptions,
  type StringSelectMenuInteraction,
} from "discord.js";
import {
  adminUsers,
  competitionAdmins,
  competitions,
  cupMatches,
  cupMatchVetoes,
  cupSettings,
  discordLinks,
  type Competition,
  type CupMatch,
  type CupMatchVeto,
  type Database,
} from "@warfork-ranked/db";
import {
  applyVetoAction,
  escapeDiscordMarkdown,
  getCurrentVetoTurn,
  getMaxMapsForMatch,
  hasPermission,
  initializeVetoState,
  isVetoComplete,
  resolveEffectiveRole,
  sanitizeEchoInput,
  type ActiveCupVetoMode,
  type CupBestOf,
  type CupVetoMode,
  type CupVetoState,
  type CupVetoStepRecord,
  type CupVetoVenue,
} from "@warfork-ranked/shared";
import type { BotRuntimeContext } from "../handlers/context.js";
import { serializeError } from "../logger.js";
import {
  buildCupMatchReadyMessage,
  buildCupUrl,
  provisionCupMatchAndNotify,
  type CupPlayerDisplay,
} from "./competitionCoordinator.js";
import { NO_MENTIONS } from "./embeds.js";
import { isSteamIdBanned, resolvePlayerContexts } from "./playerContext.js";
import type { ProvisionedServerInfo } from "./workerClient.js";

const COLOR_VETO_ACTIVE = 0x8b5cf6;
const COLOR_VETO_DONE = 0x10b981;
const MAX_BUTTON_MAPS = 15;
const BUTTONS_PER_ROW = 5;
const MAX_SELECT_OPTIONS = 25;

export interface DiscordVetoPlayerInfo {
  steamId: string;
  escapedDisplayName: string;
  discordUserId: string | null;
}

export interface VetoStartResult {
  ok: boolean;
  replyText: string;
  usedThread?: boolean;
  threadId?: string | null;
  state?: CupVetoState;
}

export interface VetoActionResult {
  ok: boolean;
  replyText?: string;
  completed?: boolean;
  state?: CupVetoState;
}

export interface VetoManagerTestOptions {
  coinTossRollFn?: () => number;
}

function sanitizeInlineCode(value: string): string {
  return value.replaceAll("`", "").replace(/[\r\n\t]+/g, " ").trim();
}

function toBestOf(value: number): CupBestOf {
  return value === 1 || value === 3 || value === 5 || value === 7 ? value : 3;
}

export function reconstructVetoStateFromRow(
  row: Pick<
    CupMatchVeto,
    | "mode"
    | "status"
    | "poolMaps"
    | "maxMaps"
    | "coinTossWinnerSteamId"
    | "firstActorSteamId"
    | "secondActorSteamId"
    | "currentStepIndex"
    | "stepsJson"
    | "pickedMaps"
    | "bannedMaps"
  >,
): CupVetoState | null {
  if (
    (row.mode !== "ban_first" && row.mode !== "pick_first") ||
    !row.coinTossWinnerSteamId ||
    !row.firstActorSteamId ||
    !row.secondActorSteamId
  ) {
    return null;
  }

  const usedMaps = new Set([...row.pickedMaps, ...row.bannedMaps]);
  const remainingMaps =
    row.status === "completed"
      ? []
      : row.poolMaps.filter((m) => !usedMaps.has(m));

  return {
    mode: row.mode as ActiveCupVetoMode,
    status: row.status as CupVetoState["status"],
    poolMaps: [...row.poolMaps],
    maxMaps: row.maxMaps,
    coinTossWinnerSteamId: row.coinTossWinnerSteamId,
    firstActorSteamId: row.firstActorSteamId,
    secondActorSteamId: row.secondActorSteamId,
    currentStepIndex: row.currentStepIndex,
    steps: [...(row.stepsJson ?? [])],
    pickedMaps: [...row.pickedMaps],
    bannedMaps: [...row.bannedMaps],
    remainingMaps,
  };
}

async function getLinkedSteamId(
  db: Pick<Database, "select">,
  discordUserId: string,
): Promise<string | null> {
  const rows = await db
    .select({ steamId: discordLinks.steamId })
    .from(discordLinks)
    .where(eq(discordLinks.discordUserId, discordUserId))
    .limit(1);
  return rows[0]?.steamId ?? null;
}

async function isHostOrStaff(
  db: Pick<Database, "select">,
  params: {
    steamId: string;
    competition: Pick<Competition, "id" | "createdBySteamId">;
    ownerSteamIds: ReadonlySet<string>;
  },
): Promise<boolean> {
  if (params.competition.createdBySteamId === params.steamId) {
    return true;
  }
  const [coAdminRows, adminRows] = await Promise.all([
    db
      .select({ steamId: competitionAdmins.steamId })
      .from(competitionAdmins)
      .where(
        and(
          eq(competitionAdmins.competitionId, params.competition.id),
          eq(competitionAdmins.steamId, params.steamId),
        ),
      )
      .limit(1),
    db
      .select({
        role: adminUsers.role,
        isActive: adminUsers.isActive,
      })
      .from(adminUsers)
      .where(eq(adminUsers.steamId, params.steamId))
      .limit(1),
  ]);
  if (coAdminRows.length > 0) {
    return true;
  }
  const role = resolveEffectiveRole(
    params.steamId,
    adminRows[0],
    params.ownerSteamIds,
  );
  return role !== null && hasPermission(role, "competitions:manage");
}

export async function authorizeVetoParticipantOrHost(
  db: Pick<Database, "select">,
  params: {
    discordUserId: string;
    competition: Pick<Competition, "id" | "createdBySteamId">;
    player1SteamId: string | null;
    player2SteamId: string | null;
    ownerSteamIds: ReadonlySet<string>;
  },
): Promise<{ ok: true; steamId: string } | { ok: false; error: string }> {
  const steamId = await getLinkedSteamId(db, params.discordUserId);
  if (!steamId) {
    return {
      ok: false,
      error:
        "You must link your Warfork Ranked Steam account with `/link` to participate in map vetoes.",
    };
  }
  if (await isSteamIdBanned(db, steamId)) {
    return {
      ok: false,
      error: "Your Warfork Ranked account is currently banned.",
    };
  }
  if (
    steamId === params.player1SteamId ||
    steamId === params.player2SteamId
  ) {
    return { ok: true, steamId };
  }
  if (
    await isHostOrStaff(db, {
      steamId,
      competition: params.competition,
      ownerSteamIds: params.ownerSteamIds,
    })
  ) {
    return { ok: true, steamId };
  }
  return {
    ok: false,
    error:
      "Only the two match participants, the cup creator, co-admins, or Warfork Ranked staff can start this veto.",
  };
}

function formatPlayerRef(
  player: DiscordVetoPlayerInfo | undefined,
  fallbackSteamId: string | null,
): string {
  if (!player) {
    return fallbackSteamId ? `\`${sanitizeInlineCode(fallbackSteamId)}\`` : "Player";
  }
  return player.discordUserId
    ? `**${player.escapedDisplayName}** (<@${player.discordUserId}>)`
    : `**${player.escapedDisplayName}**`;
}

function formatStepLine(
  step: CupVetoStepRecord,
  playersBySteamId: ReadonlyMap<string, DiscordVetoPlayerInfo>,
): string {
  const safeMap = `\`${sanitizeInlineCode(step.mapSlug)}\``;
  if (step.action === "decider") {
    return `• **Decider:** ${safeMap}`;
  }
  const actorName = step.actorSteamId
    ? (playersBySteamId.get(step.actorSteamId)?.escapedDisplayName ??
      step.actorSteamId)
    : step.actor;
  const verb = step.action === "ban" ? "❌ Banned" : "✅ Picked";
  return `• ${step.stepIndex + 1}. **${actorName}** ${verb} ${safeMap}`;
}

export function buildDiscordVetoMessage(params: {
  competition: Pick<Competition, "slug" | "title">;
  cupMatch: Pick<CupMatch, "id" | "matchKey" | "stageLabel" | "bestOf"> & {
    player1MapAdvantage?: number;
  };
  state: CupVetoState;
  playersBySteamId: ReadonlyMap<string, DiscordVetoPlayerInfo>;
  publicSiteUrl: string;
  server?: ProvisionedServerInfo | null;
  serverWarning?: string | null;
}): MessageCreateOptions & MessageEditOptions {
  const cupUrl = buildCupUrl(params.publicSiteUrl, params.competition.slug);
  const safeTitle = escapeDiscordMarkdown(params.competition.title);
  const safeStage = escapeDiscordMarkdown(params.cupMatch.stageLabel);
  const safeMatchKey = sanitizeInlineCode(params.cupMatch.matchKey);

  const firstActor = params.playersBySteamId.get(params.state.firstActorSteamId);
  const secondActor = params.playersBySteamId.get(params.state.secondActorSteamId);
  const coinWinner = params.playersBySteamId.get(
    params.state.coinTossWinnerSteamId,
  );
  const modeLabel =
    params.state.mode === "ban_first" ? "Ban-First" : "Pick-First";

  const metaParts = [
    `**${safeStage}**`,
    `**Bo${params.cupMatch.bestOf}**`,
    ...(params.cupMatch.player1MapAdvantage === 1 ? ["**1–0 (UB Adv)**"] : []),
    `${modeLabel} Veto`,
  ];

  const completed = isVetoComplete(params.state);
  const turn = completed ? null : getCurrentVetoTurn(params.state);

  const descriptionLines = [
    metaParts.join(" · "),
    `🪙 **Coin Toss Winner (Acts First):** ${formatPlayerRef(coinWinner, params.state.coinTossWinnerSteamId)}`,
    `• **Actor A:** ${formatPlayerRef(firstActor, params.state.firstActorSteamId)}`,
    `• **Actor B:** ${formatPlayerRef(secondActor, params.state.secondActorSteamId)}`,
  ];

  if (turn) {
    const activePlayer = params.playersBySteamId.get(turn.actorSteamId);
    const actionWord = turn.action === "ban" ? "**BAN**" : "**PICK**";
    descriptionLines.push(
      "",
      `👉 **Current Turn:** ${formatPlayerRef(activePlayer, turn.actorSteamId)} — choose a map to ${actionWord}`,
    );
  }

  const embed = new EmbedBuilder()
    .setColor(completed ? COLOR_VETO_DONE : COLOR_VETO_ACTIVE)
    .setTitle(
      `${completed ? "✅ Map Veto Complete" : "🗳️ Map Veto"} — ${safeTitle} (${safeMatchKey})`.slice(
        0,
        256,
      ),
    )
    .setURL(cupUrl)
    .setDescription(descriptionLines.join("\n").slice(0, 4096))
    .setFooter({
      text: `Match ${params.cupMatch.matchKey} · ${params.competition.slug} · Warfork Ranked`,
    })
    .setTimestamp();

  if (params.state.steps.length > 0) {
    embed.addFields({
      name: "Veto Log",
      value: params.state.steps
        .map((s) => formatStepLine(s, params.playersBySteamId))
        .join("\n")
        .slice(0, 1024),
      inline: false,
    });
  }

  if (completed) {
    const mapOrderLines = params.state.pickedMaps.map((m, idx) => {
      const isDecider =
        idx === params.state.pickedMaps.length - 1 &&
        params.state.pickedMaps.length > 1;
      const label = isDecider ? `Map ${idx + 1} (Decider)` : `Map ${idx + 1}`;
      return `• **${label}:** \`${sanitizeInlineCode(m)}\``;
    });
    embed.addFields({
      name: "Final Map Order",
      value: mapOrderLines.join("\n").slice(0, 1024),
      inline: false,
    });

    if (params.server) {
      embed.addFields({
        name: "Assigned Server",
        value: [
          `**${escapeDiscordMarkdown(params.server.name)}**`,
          `Console: \`/connect ${sanitizeInlineCode(params.server.connectAddress)}\``,
          `Steam: steam://connect/${sanitizeInlineCode(params.server.connectAddress)}`,
          ...(params.state.pickedMaps[0]
            ? [`Initial Map: \`${sanitizeInlineCode(params.state.pickedMaps[0])}\``]
            : []),
          ...(params.serverWarning
            ? [`⚠️ ${escapeDiscordMarkdown(params.serverWarning)}`]
            : []),
        ]
          .join("\n")
          .slice(0, 1024),
        inline: false,
      });
    } else if (params.serverWarning) {
      embed.addFields({
        name: "Server Assignment",
        value: `⚠️ ${escapeDiscordMarkdown(params.serverWarning)}`.slice(0, 1024),
        inline: false,
      });
    }

    return {
      content: `✅ Map veto complete for **${safeStage}** (\`${safeMatchKey}\`)!`,
      embeds: [embed],
      components: [],
      allowedMentions: NO_MENTIONS,
    };
  }

  const components: Array<
    ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
  > = [];

  if (turn) {
    const remaining = turn.remainingMaps;
    const actionLabel = turn.action === "ban" ? "Ban" : "Pick";
    const buttonStyle =
      turn.action === "ban" ? ButtonStyle.Danger : ButtonStyle.Success;

    if (remaining.length <= MAX_BUTTON_MAPS) {
      for (let i = 0; i < remaining.length; i += BUTTONS_PER_ROW) {
        const slice = remaining.slice(i, i + BUTTONS_PER_ROW);
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          ...slice.map((mapSlug) =>
            new ButtonBuilder()
              .setCustomId(
                `cup_veto_pick:${params.cupMatch.id}:${turn.stepIndex}:${mapSlug}`,
              )
              .setLabel(`${actionLabel}: ${mapSlug}`.slice(0, 80))
              .setStyle(buttonStyle),
          ),
        );
        components.push(row);
      }
    } else {
      for (let i = 0; i < remaining.length; i += MAX_SELECT_OPTIONS) {
        const chunkIdx = Math.floor(i / MAX_SELECT_OPTIONS);
        const slice = remaining.slice(i, i + MAX_SELECT_OPTIONS);
        const customId =
          chunkIdx === 0
            ? `cup_veto_select:${params.cupMatch.id}:${turn.stepIndex}`
            : `cup_veto_select:${params.cupMatch.id}:${turn.stepIndex}:${chunkIdx + 1}`;
        const menu = new StringSelectMenuBuilder()
          .setCustomId(customId)
          .setPlaceholder(
            chunkIdx === 0
              ? `Select a map to ${actionLabel.toLowerCase()}...`
              : `More maps to ${actionLabel.toLowerCase()}...`,
          )
          .addOptions(
            ...slice.map((mapSlug) =>
              new StringSelectMenuOptionBuilder()
                .setLabel(mapSlug.slice(0, 100))
                .setValue(mapSlug),
            ),
          );
        components.push(
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
        );
      }
    }
  }

  const activePlayer = turn
    ? params.playersBySteamId.get(turn.actorSteamId)
    : undefined;
  const activeDiscordId = activePlayer?.discordUserId ?? null;
  const content =
    turn && activeDiscordId
      ? `<@${activeDiscordId}> — it is your turn to **${turn.action.toUpperCase()}** a map.`
      : undefined;

  return {
    content,
    embeds: [embed],
    components,
    allowedMentions: {
      parse: [],
      users: activeDiscordId ? [activeDiscordId] : [],
    },
  };
}

async function loadVetoPlayersMap(
  db: Database,
  steamIds: readonly string[],
  region?: string,
): Promise<Map<string, DiscordVetoPlayerInfo>> {
  const uniqueIds = Array.from(new Set(steamIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return new Map();
  }
  const [contexts, links] = await Promise.all([
    resolvePlayerContexts(db, uniqueIds, { region }),
    db
      .select({
        steamId: discordLinks.steamId,
        discordUserId: discordLinks.discordUserId,
      })
      .from(discordLinks)
      .where(inArray(discordLinks.steamId, uniqueIds)),
  ]);
  const linkMap = new Map(links.map((l) => [l.steamId, l.discordUserId]));
  const out = new Map<string, DiscordVetoPlayerInfo>();
  for (const sid of uniqueIds) {
    out.set(sid, {
      steamId: sid,
      escapedDisplayName: contexts.get(sid)?.escapedDisplayName ?? sid,
      discordUserId: linkMap.get(sid) ?? null,
    });
  }
  return out;
}

async function updateParentMatchReadyCard(params: {
  ctx: BotRuntimeContext;
  competition: Competition;
  cupMatch: CupMatch;
  vetoMode: CupVetoMode;
  vetoVenue: CupVetoVenue;
  vetoState: {
    status: string;
    venue: string | null;
    pickedMaps: readonly string[];
    bannedMaps: readonly string[];
    discordThreadId?: string | null;
  };
  playersBySteamId: ReadonlyMap<string, DiscordVetoPlayerInfo>;
  channelId: string | null;
  messageId: string | null;
  server?: ProvisionedServerInfo | null;
}): Promise<void> {
  if (!params.channelId || !params.messageId || !params.cupMatch.player1SteamId || !params.cupMatch.player2SteamId) {
    return;
  }
  try {
    const channel = await params.ctx.client.channels.fetch(params.channelId);
    if (
      !channel ||
      typeof channel !== "object" ||
      !("messages" in channel) ||
      !channel.messages ||
      typeof (channel.messages as { fetch?: unknown }).fetch !== "function"
    ) {
      return;
    }
    const msg = await (
      channel.messages as {
        fetch: (id: string) => Promise<{
          edit: (opts: unknown) => Promise<unknown>;
        }>;
      }
    ).fetch(params.messageId);

    const p1 = params.playersBySteamId.get(params.cupMatch.player1SteamId);
    const p2 = params.playersBySteamId.get(params.cupMatch.player2SteamId);
    const player1: CupPlayerDisplay = {
      steamId: params.cupMatch.player1SteamId,
      seed: params.cupMatch.player1Seed,
      escapedDisplayName: p1?.escapedDisplayName ?? "Player 1",
      discordUserId: p1?.discordUserId ?? null,
    };
    const player2: CupPlayerDisplay = {
      steamId: params.cupMatch.player2SteamId,
      seed: params.cupMatch.player2Seed,
      escapedDisplayName: p2?.escapedDisplayName ?? "Player 2",
      discordUserId: p2?.discordUserId ?? null,
    };

    const updated = buildCupMatchReadyMessage({
      competition: params.competition,
      cupMatch: params.cupMatch,
      player1,
      player2,
      server: params.server ?? null,
      mapSlug:
        params.vetoState.status === "completed"
          ? (params.vetoState.pickedMaps[0] ?? null)
          : null,
      vetoMode: params.vetoMode,
      vetoVenue: params.vetoVenue,
      vetoState: params.vetoState,
      publicSiteUrl: params.ctx.env.publicSiteUrl,
      includePings: false,
    });

    await msg.edit({
      embeds: updated.embeds,
      components: updated.components,
      allowedMentions: NO_MENTIONS,
    });
  } catch (err: unknown) {
    params.ctx.logger.warn("cup_veto_parent_card_update_failed", {
      cupMatchId: params.cupMatch.id,
      error: serializeError(err),
    });
  }
}

export async function startDiscordVeto(
  ctx: BotRuntimeContext,
  interaction: ButtonInteraction,
  cupMatchId: number,
  testOptions?: VetoManagerTestOptions,
): Promise<VetoStartResult> {
  const matchRows = await ctx.db
    .select()
    .from(cupMatches)
    .where(eq(cupMatches.id, cupMatchId))
    .limit(1);
  const match = matchRows[0];
  if (
    !match ||
    (match.status !== "ready" && match.status !== "in_progress") ||
    !match.player1SteamId ||
    !match.player2SteamId
  ) {
    return {
      ok: false,
      replyText: "This match is not currently ready for map veto.",
    };
  }

  const [compRows, settingsRows] = await Promise.all([
    ctx.db
      .select()
      .from(competitions)
      .where(eq(competitions.id, match.competitionId))
      .limit(1),
    ctx.db
      .select()
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, match.competitionId))
      .limit(1),
  ]);

  const comp = compRows[0];
  const settings = settingsRows[0];
  if (!comp || comp.type !== "cup" || !settings) {
    return { ok: false, replyText: "Cup not found." };
  }

  const vetoMode = (settings.vetoMode ?? "none") as CupVetoMode;
  const vetoVenue = (settings.vetoVenue ?? "either") as CupVetoVenue;
  if (vetoMode === "none") {
    return {
      ok: false,
      replyText: "Map veto is not enabled for this cup.",
    };
  }
  if (vetoVenue === "ingame_only") {
    return {
      ok: false,
      replyText:
        "This cup is configured for **in-game veto only**. Join the assigned server to veto.",
    };
  }

  const auth = await authorizeVetoParticipantOrHost(ctx.db, {
    discordUserId: interaction.user.id,
    competition: comp,
    player1SteamId: match.player1SteamId,
    player2SteamId: match.player2SteamId,
    ownerSteamIds: ctx.env.adminOwnerSteamIds,
  });
  if (!auth.ok) {
    return { ok: false, replyText: auth.error };
  }

  const bestOf = toBestOf(match.bestOf);
  const p1Advantage = match.player1MapAdvantage === 1 ? 1 : 0;
  const maxMaps = getMaxMapsForMatch(bestOf, p1Advantage);
  const rollFn = testOptions?.coinTossRollFn ?? (() => randomInt(0, 2));

  const txOutcome = await ctx.db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_veto:${match.id}`}))`,
    );

    const lockedMatchRows = await tx
      .select({ status: cupMatches.status })
      .from(cupMatches)
      .where(eq(cupMatches.id, match.id))
      .for("update")
      .limit(1);
    const lockedMatchStatus = lockedMatchRows[0]?.status;
    if (
      lockedMatchStatus !== "ready" &&
      lockedMatchStatus !== "in_progress"
    ) {
      return { kind: "match_not_open" as const };
    }

    const existingRows = await tx
      .select()
      .from(cupMatchVetoes)
      .where(eq(cupMatchVetoes.cupMatchId, match.id))
      .for("update")
      .limit(1);
    const existing = existingRows[0] ?? null;

    if (
      existing &&
      existing.venue === "ingame" &&
      existing.status !== "pending"
    ) {
      return { kind: "locked_ingame" as const };
    }
    if (existing && existing.status === "completed") {
      return { kind: "already_completed" as const, existing };
    }
    if (
      existing &&
      existing.venue === "discord" &&
      existing.status === "in_progress"
    ) {
      return { kind: "already_in_progress" as const, existing };
    }

    const poolMaps =
      existing && existing.poolMaps.length >= maxMaps
        ? existing.poolMaps
        : comp.mappoolSlugs;

    const now = new Date();
    const state = initializeVetoState({
      mode: vetoMode,
      poolMaps,
      maxMaps,
      player1SteamId: match.player1SteamId!,
      player2SteamId: match.player2SteamId!,
      coinTossRoll: rollFn(),
      at: now.toISOString(),
    });

    const cardChannelId =
      existing?.discordChannelId ?? interaction.channelId ?? null;
    const cardMessageId =
      existing?.discordMessageId ?? interaction.message?.id ?? null;

    await tx
      .insert(cupMatchVetoes)
      .values({
        cupMatchId: match.id,
        competitionId: comp.id,
        mode: vetoMode,
        venue: "discord",
        status: state.status,
        poolMaps: state.poolMaps,
        maxMaps: state.maxMaps,
        coinTossWinnerSteamId: state.coinTossWinnerSteamId,
        firstActorSteamId: state.firstActorSteamId,
        secondActorSteamId: state.secondActorSteamId,
        currentStepIndex: state.currentStepIndex,
        stepsJson: state.steps,
        pickedMaps: state.pickedMaps,
        bannedMaps: state.bannedMaps,
        discordChannelId: cardChannelId,
        discordMessageId: cardMessageId,
        startedAt: now,
        completedAt: isVetoComplete(state) ? now : null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: cupMatchVetoes.cupMatchId,
        set: {
          mode: vetoMode,
          venue: "discord",
          status: state.status,
          poolMaps: state.poolMaps,
          maxMaps: state.maxMaps,
          coinTossWinnerSteamId: state.coinTossWinnerSteamId,
          firstActorSteamId: state.firstActorSteamId,
          secondActorSteamId: state.secondActorSteamId,
          currentStepIndex: state.currentStepIndex,
          stepsJson: state.steps,
          pickedMaps: state.pickedMaps,
          bannedMaps: state.bannedMaps,
          discordChannelId: cardChannelId,
          discordMessageId: cardMessageId,
          startedAt: now,
          completedAt: isVetoComplete(state) ? now : null,
          updatedAt: now,
        },
        setWhere: eq(cupMatchVetoes.status, "pending"),
      });

    return {
      kind: "started" as const,
      state,
      cardChannelId,
      cardMessageId,
    };
  });

  if (txOutcome.kind === "match_not_open") {
    return {
      ok: false,
      replyText: `Match \`${sanitizeInlineCode(match.matchKey)}\` is no longer open for map veto.`,
    };
  }

  if (txOutcome.kind === "locked_ingame") {
    return {
      ok: false,
      replyText:
        "🔒 In-game map veto has already started on the game server for this match.",
    };
  }
  if (txOutcome.kind === "already_completed") {
    return {
      ok: false,
      replyText: `✅ Map veto is already completed for \`${sanitizeInlineCode(match.matchKey)}\`: ${txOutcome.existing.pickedMaps.map((m) => `\`${sanitizeInlineCode(m)}\``).join(" → ")}.`,
    };
  }
  if (txOutcome.kind === "already_in_progress") {
    const threadHint = txOutcome.existing.discordThreadId
      ? ` Continue in <#${txOutcome.existing.discordThreadId}>.`
      : "";
    return {
      ok: false,
      replyText: `🗳️ Discord map veto is already in progress for \`${sanitizeInlineCode(match.matchKey)}\`.${threadHint}`,
    };
  }

  const { state, cardChannelId, cardMessageId } = txOutcome;
  const playersBySteamId = await loadVetoPlayersMap(
    ctx.db,
    [match.player1SteamId, match.player2SteamId],
    comp.regions[0],
  );

  let serverInfo: ProvisionedServerInfo | null = null;
  let serverWarning: string | null = null;

  // If 1-map pool completed immediately, auto-provision if enabled
  if (isVetoComplete(state) && settings.autoProvisionServers && match.serverId === null) {
    const provRes = ctx.competitionCoordinator?.provisionMatchAndNotify
      ? await ctx.competitionCoordinator.provisionMatchAndNotify(
          comp.id,
          match.id,
          { initialMapSlug: state.pickedMaps[0] ?? null },
        )
      : await provisionCupMatchAndNotify(
          {
            db: ctx.db,
            discordClient: ctx.client,
            workerClient: ctx.workerClient,
            env: ctx.env,
            logger: ctx.logger,
          },
          comp.id,
          match.id,
          { initialMapSlug: state.pickedMaps[0] ?? null },
        );
    serverInfo = provRes.server;
    serverWarning = provRes.warning ?? null;
  }

  const vetoPayload = buildDiscordVetoMessage({
    competition: comp,
    cupMatch: match,
    state,
    playersBySteamId,
    publicSiteUrl: ctx.env.publicSiteUrl,
    server: serverInfo,
    serverWarning,
  });

  let usedThread = false;
  let threadId: string | null = null;

  const msgWithThread = interaction.message as unknown as {
    startThread?: (opts: {
      name: string;
      autoArchiveDuration: ThreadAutoArchiveDuration;
    }) => Promise<{
      id: string;
      send: (opts: MessageCreateOptions) => Promise<unknown>;
    }>;
    edit?: (opts: MessageEditOptions) => Promise<unknown>;
  };

  if (typeof msgWithThread?.startThread === "function") {
    try {
      const threadName = `Veto ${match.matchKey} — ${comp.title}`.slice(0, 100);
      const thread = await msgWithThread.startThread({
        name: threadName,
        autoArchiveDuration: ThreadAutoArchiveDuration.OneHour,
      });
      await thread.send(vetoPayload);
      usedThread = true;
      threadId = thread.id;

      await ctx.db
        .update(cupMatchVetoes)
        .set({
          discordThreadId: thread.id,
          updatedAt: new Date(),
        })
        .where(eq(cupMatchVetoes.cupMatchId, match.id));

      await updateParentMatchReadyCard({
        ctx,
        competition: comp,
        cupMatch: match,
        vetoMode,
        vetoVenue,
        vetoState: {
          status: state.status,
          venue: "discord",
          pickedMaps: state.pickedMaps,
          bannedMaps: state.bannedMaps,
          discordThreadId: thread.id,
        },
        playersBySteamId,
        channelId: cardChannelId,
        messageId: cardMessageId,
        server: serverInfo,
      });
    } catch (err: unknown) {
      ctx.logger.warn("cup_veto_thread_create_fallback", {
        cupMatchId: match.id,
        error: serializeError(err),
      });
    }
  }

  if (!usedThread && typeof msgWithThread?.edit === "function") {
    await msgWithThread.edit({
      content: vetoPayload.content,
      embeds: vetoPayload.embeds,
      components: vetoPayload.components,
      allowedMentions: vetoPayload.allowedMentions,
    });
  }

  return {
    ok: true,
    usedThread,
    threadId,
    state,
    replyText: usedThread && threadId
      ? `🗳️ Started Discord map veto for \`${sanitizeInlineCode(match.matchKey)}\` in <#${threadId}>!`
      : `🗳️ Started Discord map veto for \`${sanitizeInlineCode(match.matchKey)}\`!`,
  };
}

export async function submitDiscordVetoAction(
  ctx: BotRuntimeContext,
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  params: {
    cupMatchId: number;
    expectedStepIndex: number;
    mapSlug: string;
  },
): Promise<VetoActionResult> {
  const callerSteamId = await getLinkedSteamId(ctx.db, interaction.user.id);
  if (!callerSteamId) {
    return {
      ok: false,
      replyText:
        "You must link your Warfork Ranked Steam account with `/link` to vote in the map veto.",
    };
  }
  if (await isSteamIdBanned(ctx.db, callerSteamId)) {
    return {
      ok: false,
      replyText: "Your Warfork Ranked account is currently banned.",
    };
  }

  const txOutcome = await ctx.db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_veto:${params.cupMatchId}`}))`,
    );

    const lockedMatchRows = await tx
      .select({ status: cupMatches.status })
      .from(cupMatches)
      .where(eq(cupMatches.id, params.cupMatchId))
      .for("update")
      .limit(1);
    const lockedMatchStatus = lockedMatchRows[0]?.status;
    if (
      lockedMatchStatus !== "ready" &&
      lockedMatchStatus !== "in_progress"
    ) {
      return { kind: "already_completed" as const };
    }

    const vetoRows = await tx
      .select()
      .from(cupMatchVetoes)
      .where(eq(cupMatchVetoes.cupMatchId, params.cupMatchId))
      .for("update")
      .limit(1);
    const vetoRow = vetoRows[0];
    if (!vetoRow) {
      return { kind: "not_found" as const };
    }
    if (vetoRow.venue === "ingame") {
      return { kind: "locked_ingame" as const };
    }
    if (vetoRow.status === "completed") {
      return { kind: "already_completed" as const };
    }
    if (vetoRow.status !== "in_progress") {
      return { kind: "not_started" as const };
    }

    const currentState = reconstructVetoStateFromRow(vetoRow);
    if (!currentState) {
      return { kind: "not_started" as const };
    }

    const turn = getCurrentVetoTurn(currentState);
    if (!turn) {
      return { kind: "already_completed" as const };
    }
    if (turn.stepIndex !== params.expectedStepIndex) {
      return { kind: "stale_step" as const };
    }
    if (callerSteamId !== turn.actorSteamId) {
      return {
        kind: "not_your_turn" as const,
        expectedActorSteamId: turn.actorSteamId,
        action: turn.action,
      };
    }

    const now = new Date();
    let nextState: CupVetoState;
    try {
      nextState = applyVetoAction(currentState, {
        actorSteamId: callerSteamId,
        mapSlug: params.mapSlug,
        at: now.toISOString(),
      });
    } catch (err: unknown) {
      return {
        kind: "invalid_action" as const,
        error: err instanceof Error ? err.message : "Invalid veto selection.",
      };
    }

    await tx
      .update(cupMatchVetoes)
      .set({
        status: nextState.status,
        currentStepIndex: nextState.currentStepIndex,
        stepsJson: nextState.steps,
        pickedMaps: nextState.pickedMaps,
        bannedMaps: nextState.bannedMaps,
        completedAt: isVetoComplete(nextState) ? now : null,
        updatedAt: now,
      })
      .where(eq(cupMatchVetoes.cupMatchId, params.cupMatchId));

    return {
      kind: "applied" as const,
      vetoRow,
      nextState,
    };
  });

  switch (txOutcome.kind) {
    case "not_found":
    case "not_started":
      return {
        ok: false,
        replyText: "No active Discord map veto was found for this match.",
      };
    case "locked_ingame":
      return {
        ok: false,
        replyText: "This match's veto is locked to in-game.",
      };
    case "already_completed":
      return {
        ok: false,
        replyText: "This map veto is already complete.",
      };
    case "stale_step":
      return {
        ok: false,
        replyText: "That veto step has already been completed. Use the latest buttons.",
      };
    case "not_your_turn":
      return {
        ok: false,
        replyText: `⏳ It is not your turn to **${txOutcome.action.toUpperCase()}** a map right now.`,
      };
    case "invalid_action":
      return {
        ok: false,
        replyText: txOutcome.error,
      };
    case "applied":
      break;
  }

  const { vetoRow, nextState } = txOutcome;
  const [compRows, settingsRows, matchRows] = await Promise.all([
    ctx.db
      .select()
      .from(competitions)
      .where(eq(competitions.id, vetoRow.competitionId))
      .limit(1),
    ctx.db
      .select()
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, vetoRow.competitionId))
      .limit(1),
    ctx.db
      .select()
      .from(cupMatches)
      .where(eq(cupMatches.id, vetoRow.cupMatchId))
      .limit(1),
  ]);

  const comp = compRows[0];
  const settings = settingsRows[0];
  const match = matchRows[0];
  if (!comp || !settings || !match) {
    return { ok: true, completed: isVetoComplete(nextState), state: nextState };
  }

  const playersBySteamId = await loadVetoPlayersMap(
    ctx.db,
    [
      nextState.firstActorSteamId,
      nextState.secondActorSteamId,
      ...(match.player1SteamId ? [match.player1SteamId] : []),
      ...(match.player2SteamId ? [match.player2SteamId] : []),
    ],
    comp.regions[0],
  );

  const completed = isVetoComplete(nextState);
  let serverInfo: ProvisionedServerInfo | null = null;
  let serverWarning: string | null = null;

  if (completed && settings.autoProvisionServers && match.serverId === null) {
    const provRes = ctx.competitionCoordinator?.provisionMatchAndNotify
      ? await ctx.competitionCoordinator.provisionMatchAndNotify(
          comp.id,
          match.id,
          { initialMapSlug: nextState.pickedMaps[0] ?? null },
        )
      : await provisionCupMatchAndNotify(
          {
            db: ctx.db,
            discordClient: ctx.client,
            workerClient: ctx.workerClient,
            env: ctx.env,
            logger: ctx.logger,
          },
          comp.id,
          match.id,
          { initialMapSlug: nextState.pickedMaps[0] ?? null },
        );
    serverInfo = provRes.server;
    serverWarning = provRes.warning ?? null;
  }

  const updatedVetoMsg = buildDiscordVetoMessage({
    competition: comp,
    cupMatch: match,
    state: nextState,
    playersBySteamId,
    publicSiteUrl: ctx.env.publicSiteUrl,
    server: serverInfo,
    serverWarning,
  });

  const editableMsg = interaction.message as unknown as {
    edit?: (opts: MessageEditOptions) => Promise<unknown>;
  };
  if (typeof editableMsg?.edit === "function") {
    await editableMsg.edit({
      content: updatedVetoMsg.content,
      embeds: updatedVetoMsg.embeds,
      components: updatedVetoMsg.components,
      allowedMentions: updatedVetoMsg.allowedMentions,
    });
  }

  if (completed && vetoRow.discordThreadId) {
    await updateParentMatchReadyCard({
      ctx,
      competition: comp,
      cupMatch: match,
      vetoMode: (settings.vetoMode ?? "none") as CupVetoMode,
      vetoVenue: (settings.vetoVenue ?? "either") as CupVetoVenue,
      vetoState: {
        status: "completed",
        venue: "discord",
        pickedMaps: nextState.pickedMaps,
        bannedMaps: nextState.bannedMaps,
        discordThreadId: vetoRow.discordThreadId,
      },
      playersBySteamId,
      channelId: vetoRow.discordChannelId,
      messageId: vetoRow.discordMessageId,
      server: serverInfo,
    });
  }

  return {
    ok: true,
    completed,
    state: nextState,
  };
}

export async function handleCupVetoButton(
  interaction: ButtonInteraction,
  ctx: BotRuntimeContext,
): Promise<boolean> {
  const { customId } = interaction;

  if (customId.startsWith("cup_veto_start:")) {
    const cupMatchId = Number.parseInt(customId.slice("cup_veto_start:".length), 10);
    if (!Number.isSafeInteger(cupMatchId) || cupMatchId <= 0) {
      return true;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await startDiscordVeto(ctx, interaction, cupMatchId);
    await interaction.editReply({
      content: res.replyText,
      allowedMentions: NO_MENTIONS,
    });
    return true;
  }

  if (customId.startsWith("cup_veto_pick:")) {
    const parts = customId.split(":");
    const cupMatchId = Number.parseInt(parts[1] ?? "", 10);
    const stepIndex = Number.parseInt(parts[2] ?? "", 10);
    const mapSlug = parts[3] ?? "";
    if (
      !Number.isSafeInteger(cupMatchId) ||
      cupMatchId <= 0 ||
      !Number.isSafeInteger(stepIndex) ||
      stepIndex < 0 ||
      !mapSlug
    ) {
      return true;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await submitDiscordVetoAction(ctx, interaction, {
      cupMatchId,
      expectedStepIndex: stepIndex,
      mapSlug,
    });
    if (!res.ok) {
      await interaction.editReply({
        content: res.replyText ?? "Unable to record veto selection.",
        allowedMentions: NO_MENTIONS,
      });
    } else {
      await interaction.editReply({
        content: res.completed
          ? `✅ Recorded \`${sanitizeInlineCode(mapSlug)}\` — map veto complete!`
          : `✅ Recorded \`${sanitizeInlineCode(mapSlug)}\`.`,
        allowedMentions: NO_MENTIONS,
      });
    }
    return true;
  }

  return false;
}

export async function handleCupVetoSelectMenu(
  interaction: StringSelectMenuInteraction,
  ctx: BotRuntimeContext,
): Promise<boolean> {
  if (!interaction.customId.startsWith("cup_veto_select:")) {
    return false;
  }
  const parts = interaction.customId.split(":");
  const cupMatchId = Number.parseInt(parts[1] ?? "", 10);
  const stepIndex = Number.parseInt(parts[2] ?? "", 10);
  const mapSlug = interaction.values[0] ?? "";
  if (
    !Number.isSafeInteger(cupMatchId) ||
    cupMatchId <= 0 ||
    !Number.isSafeInteger(stepIndex) ||
    stepIndex < 0 ||
    !mapSlug
  ) {
    return true;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const res = await submitDiscordVetoAction(ctx, interaction, {
    cupMatchId,
    expectedStepIndex: stepIndex,
    mapSlug,
  });

  if (!res.ok) {
    await interaction.editReply({
      content: res.replyText ?? "Unable to record veto selection.",
      allowedMentions: NO_MENTIONS,
    });
  } else {
    await interaction.editReply({
      content: res.completed
        ? `✅ Recorded \`${sanitizeInlineCode(mapSlug)}\` — map veto complete!`
        : `✅ Recorded \`${sanitizeInlineCode(mapSlug)}\`.`,
      allowedMentions: NO_MENTIONS,
    });
  }
  return true;
}

export async function executeCupVetoReset(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    slug: string;
    matchKey: string;
  },
): Promise<{ ok: boolean; replyText: string }> {
  const compRows = await ctx.db
    .select()
    .from(competitions)
    .where(eq(competitions.slug, params.slug))
    .limit(1);
  const comp = compRows[0];
  if (!comp || comp.type !== "cup" || comp.status === "draft") {
    return { ok: false, replyText: "Cup not found." };
  }

  const steamId = await getLinkedSteamId(ctx.db, params.discordUserId);
  if (!steamId) {
    return {
      ok: false,
      replyText:
        "You must link your Warfork Ranked Steam account with `/link` first.",
    };
  }
  if (await isSteamIdBanned(ctx.db, steamId)) {
    return {
      ok: false,
      replyText: "Your Warfork Ranked account is currently banned.",
    };
  }
  const authorized = await isHostOrStaff(ctx.db, {
    steamId,
    competition: comp,
    ownerSteamIds: ctx.env.adminOwnerSteamIds,
  });
  if (!authorized) {
    return {
      ok: false,
      replyText:
        "Only the cup creator, assigned co-admins, or linked Warfork Ranked staff can reset a map veto.",
    };
  }

  const normalizedKey = params.matchKey.trim().toUpperCase();
  const matchRows = await ctx.db
    .select()
    .from(cupMatches)
    .where(
      and(
        eq(cupMatches.competitionId, comp.id),
        sql`UPPER(${cupMatches.matchKey}) = ${normalizedKey}`,
      ),
    )
    .limit(1);
  const match = matchRows[0];
  if (!match) {
    return {
      ok: false,
      replyText: `Match \`${sanitizeEchoInput(params.matchKey, 16)}\` was not found in **${escapeDiscordMarkdown(comp.title)}**.`,
    };
  }
  if (match.status === "completed" || match.status === "bye") {
    return {
      ok: false,
      replyText: `Cannot reset map veto for \`${sanitizeInlineCode(match.matchKey)}\` because the match is already **${match.status}**.`,
    };
  }

  const resetResult = await ctx.db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_veto:${match.id}`}))`,
    );

    const existingRows = await tx
      .select()
      .from(cupMatchVetoes)
      .where(eq(cupMatchVetoes.cupMatchId, match.id))
      .for("update")
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { existed: false as const };
    }

    await tx
      .update(cupMatchVetoes)
      .set({
        venue: null,
        status: "pending",
        coinTossWinnerSteamId: null,
        firstActorSteamId: null,
        secondActorSteamId: null,
        currentStepIndex: 0,
        stepsJson: [],
        pickedMaps: [],
        bannedMaps: [],
        discordThreadId: null,
        startedAt: null,
        completedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(cupMatchVetoes.cupMatchId, match.id));

    return {
      existed: true as const,
      discordChannelId: existing.discordChannelId,
      discordMessageId: existing.discordMessageId,
      priorThreadId: existing.discordThreadId,
    };
  });

  if (!resetResult.existed) {
    return {
      ok: true,
      replyText: `No veto record exists yet for \`${sanitizeInlineCode(match.matchKey)}\` — players can start a fresh veto right away.`,
    };
  }

  // S7-03: Re-render the parent Match-Ready card so Start Discord Veto / Provision Server buttons are re-enabled
  if (
    resetResult.discordChannelId &&
    resetResult.discordMessageId &&
    match.player1SteamId &&
    match.player2SteamId
  ) {
    try {
      const settingsRows = await ctx.db
        .select({
          vetoMode: cupSettings.vetoMode,
          vetoVenue: cupSettings.vetoVenue,
        })
        .from(cupSettings)
        .where(eq(cupSettings.competitionId, comp.id))
        .limit(1);
      const settings = settingsRows[0];
      if (settings && settings.vetoMode !== "none") {
        const playersBySteamId = await loadVetoPlayersMap(
          ctx.db,
          [match.player1SteamId, match.player2SteamId],
          comp.regions[0],
        );
        await updateParentMatchReadyCard({
          ctx,
          competition: comp,
          cupMatch: match,
          vetoMode: settings.vetoMode as CupVetoMode,
          vetoVenue: (settings.vetoVenue ?? "either") as CupVetoVenue,
          vetoState: {
            status: "pending",
            venue: null,
            pickedMaps: [],
            bannedMaps: [],
            discordThreadId: null,
          },
          playersBySteamId,
          channelId: resetResult.discordChannelId,
          messageId: resetResult.discordMessageId,
        });
      }
    } catch (cardErr: unknown) {
      ctx.logger.warn("cup_veto_reset_card_restore_failed", {
        cupMatchId: match.id,
        error: serializeError(cardErr),
      });
    }
  }

  if (resetResult.priorThreadId) {
    try {
      const thread = await ctx.client.channels.fetch(resetResult.priorThreadId);
      if (thread && "setArchived" in thread && typeof thread.setArchived === "function") {
        await (thread as { setArchived: (archived: boolean) => Promise<unknown> }).setArchived(true);
      }
    } catch {
      // Best-effort archive of superseded veto thread
    }
  }

  return {
    ok: true,
    replyText: `🔄 Reset map veto for \`${sanitizeInlineCode(match.matchKey)}\` (**${escapeDiscordMarkdown(comp.title)}**) back to **pending**. Players can now start a fresh veto.`,
  };
}
