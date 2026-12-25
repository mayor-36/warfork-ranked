import { and, asc, count, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  clipRenderPresets,
  competitionAdmins,
  competitionDiscordChannels,
  competitions,
  cupMatchGames,
  cupMatches,
  cupRegistrations,
  cupSettings,
  cupVods,
  maps,
  pickupMappools,
  players,
  servers,
} from "@warfork-ranked/db";
import type { CupBestOfRules } from "@warfork-ranked/shared";
import {
  isActiveCompetitionStatus,
  runAsCompetitionManager,
  type CompetitionManagerAccess,
} from "./manageAuth.js";

export interface ManageMapChoice {
  slug: string;
  displayName: string;
}

export interface ManagePickupPoolChoice {
  id: number;
  slug: string;
  displayName: string;
  mapSlugs: string[];
}

export interface ManagePresetChoice {
  id: number;
  slug: string;
  name: string;
  isDefault: boolean;
}

export interface ManagedCompetitionListItem {
  id: number;
  slug: string;
  type: string;
  title: string;
  superRegion: string;
  regions: string[];
  status: string;
  startsAt: Date;
  createdBySteamId: string;
  format: string | null;
  maxPlayers: number | null;
  mainCount: number;
  checkedInCount: number;
  roleLabel: "staff" | "creator" | "co_admin";
}

export async function loadCreateCupFormChoices(access: CompetitionManagerAccess): Promise<{
  maps: ManageMapChoice[];
  pickupPools: ManagePickupPoolChoice[];
}> {
  return runAsCompetitionManager(access, async (tx) => {
    const [mapRows, poolRows] = await Promise.all([
      tx
        .select({
          slug: maps.slug,
          displayName: maps.displayName,
        })
        .from(maps)
        .where(
          and(
            eq(maps.isActive, true),
            sql`'duel' = ANY(${maps.gametypes})`,
          ),
        )
        .orderBy(asc(maps.slug)),
      tx
        .select({
          id: pickupMappools.id,
          slug: pickupMappools.slug,
          displayName: pickupMappools.displayName,
          mapSlugs: pickupMappools.mapSlugs,
        })
        .from(pickupMappools)
        .where(
          and(
            eq(pickupMappools.isActive, true),
            eq(pickupMappools.gametype, "duel"),
          ),
        )
        .orderBy(asc(pickupMappools.displayName)),
    ]);

    return {
      maps: mapRows.map((m) => ({
        slug: m.slug,
        displayName: m.displayName || m.slug,
      })),
      pickupPools: poolRows.map((p) => ({
        id: p.id,
        slug: p.slug,
        displayName: p.displayName,
        mapSlugs: p.mapSlugs,
      })),
    };
  });
}

export async function listManagedCompetitions(
  access: CompetitionManagerAccess,
): Promise<{
  items: ManagedCompetitionListItem[];
  activeOwnedCount: number;
}> {
  return runAsCompetitionManager(access, async (tx) => {
    const coAdminRows =
      access.mode === "staff"
        ? []
        : await tx
            .select({ competitionId: competitionAdmins.competitionId })
            .from(competitionAdmins)
            .where(eq(competitionAdmins.steamId, access.actorSteamId));
    const coAdminIds = coAdminRows.map((r) => r.competitionId);

    const compRows =
      access.mode === "staff"
        ? await tx
            .select()
            .from(competitions)
            .orderBy(desc(competitions.startsAt), desc(competitions.id))
            .limit(100)
        : await tx
            .select()
            .from(competitions)
            .where(
              coAdminIds.length > 0
                ? or(
                    eq(competitions.createdBySteamId, access.actorSteamId),
                    inArray(competitions.id, coAdminIds),
                  )
                : eq(competitions.createdBySteamId, access.actorSteamId),
            )
            .orderBy(desc(competitions.startsAt), desc(competitions.id))
            .limit(100);

    if (compRows.length === 0) {
      return { items: [], activeOwnedCount: 0 };
    }

    const compIds = compRows.map((c) => c.id);
    const [settingsRows, regCountRows] = await Promise.all([
      tx
        .select()
        .from(cupSettings)
        .where(inArray(cupSettings.competitionId, compIds)),
      tx
        .select({
          competitionId: cupRegistrations.competitionId,
          status: cupRegistrations.status,
          wasWaitlisted: cupRegistrations.wasWaitlisted,
          cnt: count(),
        })
        .from(cupRegistrations)
        .where(inArray(cupRegistrations.competitionId, compIds))
        .groupBy(
          cupRegistrations.competitionId,
          cupRegistrations.status,
          cupRegistrations.wasWaitlisted,
        ),
    ]);

    const settingsByComp = new Map(settingsRows.map((s) => [s.competitionId, s]));
    const mainByComp = new Map<number, number>();
    const checkedByComp = new Map<number, number>();
    for (const r of regCountRows) {
      const n = Number(r.cnt) || 0;
      if ((r.status === "registered" || r.status === "checked_in") && !r.wasWaitlisted) {
        mainByComp.set(r.competitionId, (mainByComp.get(r.competitionId) ?? 0) + n);
      }
      if (r.status === "checked_in") {
        checkedByComp.set(r.competitionId, (checkedByComp.get(r.competitionId) ?? 0) + n);
      }
    }

    let activeOwnedCount = 0;
    const coAdminIdSet = new Set(coAdminIds);

    const items: ManagedCompetitionListItem[] = compRows.map((c) => {
      const isCreator = c.createdBySteamId === access.actorSteamId;
      if (isCreator && isActiveCompetitionStatus(c.status)) {
        activeOwnedCount++;
      }
      const s = settingsByComp.get(c.id);
      return {
        id: c.id,
        slug: c.slug,
        type: c.type,
        title: c.title,
        superRegion: c.superRegion,
        regions: c.regions,
        status: c.status,
        startsAt: c.startsAt,
        createdBySteamId: c.createdBySteamId,
        format: s?.format ?? null,
        maxPlayers: s?.maxPlayers ?? null,
        mainCount: mainByComp.get(c.id) ?? 0,
        checkedInCount: checkedByComp.get(c.id) ?? 0,
        roleLabel:
          isCreator
            ? "creator"
            : coAdminIdSet.has(c.id)
              ? "co_admin"
              : "staff",
      };
    });

    return { items, activeOwnedCount };
  });
}

export interface ManageCupDetailData {
  settings: {
    format: string;
    checkInOpensAt: Date;
    checkInClosesAt: Date;
    minPlayers: number;
    maxPlayers: number;
    seedingMode: string;
    allowAnyMapAutoPull: boolean;
    hasThirdPlaceMatch: boolean;
    grandFinalReset: boolean;
    bestOfRulesJson: CupBestOfRules;
    autoProvisionServers: boolean;
    bracketGeneratedAt: Date | null;
  };
  registrations: Array<{
    id: number;
    steamId: string;
    nameClean: string;
    status: string;
    wasWaitlisted: boolean;
    seed: number | null;
    seedOrdinalSnapshot: number | null;
    seedRatingSnapshot: number | null;
    seedRegionSnapshot: string | null;
    registeredAt: Date;
    checkedInAt: Date | null;
  }>;
  admins: Array<{
    steamId: string;
    nameClean: string;
    addedBySteamId: string;
    createdAt: Date;
  }>;
  discordChannels: Array<{
    channelId: string;
    discordServerId: string;
    boundBySteamId: string;
    createdAt: Date;
  }>;
  matches: Array<{
    id: number;
    matchKey: string;
    bracketSection: string;
    roundNumber: number;
    matchOrder: number;
    stageLabel: string;
    bestOf: number;
    status: string;
    player1SteamId: string | null;
    player1Name: string;
    player1Seed: number | null;
    player1Wins: number;
    player2SteamId: string | null;
    player2Name: string;
    player2Seed: number | null;
    player2Wins: number;
    winnerSteamId: string | null;
    loserSteamId: string | null;
    isWalkover: boolean;
    manualOverride: boolean;
    adminNote: string | null;
    nextWinnerMatchId: number | null;
    nextWinnerSlot: number | null;
    nextLoserMatchId: number | null;
    nextLoserSlot: number | null;
    serverId: number | null;
    serverName: string | null;
    serverProvisionedAt: Date | null;
    externalVodUrl: string | null;
    games: Array<{
      id: number;
      gameNumber: number;
      matchId: number | null;
      mapName: string | null;
      player1Score: number | null;
      player2Score: number | null;
      winnerSteamId: string;
      forfeit: boolean;
      source: string;
      playedAt: Date;
    }>;
  }>;
  vods: Array<{
    id: number;
    cupMatchId: number;
    matchKey: string;
    stageLabel: string;
    povMode: string;
    povSteamId: string | null;
    tier: string;
    codec: string;
    presetId: number | null;
    includeTitleCards: boolean;
    sourceMatchIds: number[];
    status: string;
    progressPct: number;
    stageText: string | null;
    errorText: string | null;
    r2Key: string | null;
    fileSizeBytes: number | null;
    durationSec: number | null;
    chaptersText: string;
    expiresAt: Date | null;
    createdAt: Date;
    completedAt: Date | null;
  }>;
  maps: ManageMapChoice[];
  pickupPools: ManagePickupPoolChoice[];
  presets: ManagePresetChoice[];
  activeGlobalVodCount: number;
  activeCompVodCount: number;
}

const SECTION_ORDER: Readonly<Record<string, number>> = {
  winners: 0,
  losers: 1,
  grand_final: 2,
  third_place: 3,
};

export async function loadManagedCupDetail(
  access: CompetitionManagerAccess,
  compId: number,
): Promise<ManageCupDetailData | null> {
  return runAsCompetitionManager(access, async (tx) => {
    const [
      settingsRows,
      regRows,
      adminRows,
      channelRows,
      matchRows,
      gameRows,
      vodRows,
      globalVodRows,
      mapRows,
      poolRows,
      presetRows,
    ] = await Promise.all([
      tx
        .select()
        .from(cupSettings)
        .where(eq(cupSettings.competitionId, compId))
        .limit(1),
      tx
        .select()
        .from(cupRegistrations)
        .where(eq(cupRegistrations.competitionId, compId))
        .orderBy(asc(cupRegistrations.registeredAt), asc(cupRegistrations.id)),
      tx
        .select()
        .from(competitionAdmins)
        .where(eq(competitionAdmins.competitionId, compId))
        .orderBy(asc(competitionAdmins.createdAt)),
      tx
        .select({
          channelId: competitionDiscordChannels.channelId,
          discordServerId: competitionDiscordChannels.discordServerId,
          boundBySteamId: competitionDiscordChannels.boundBySteamId,
          createdAt: competitionDiscordChannels.createdAt,
        })
        .from(competitionDiscordChannels)
        .where(eq(competitionDiscordChannels.competitionId, compId))
        .orderBy(asc(competitionDiscordChannels.createdAt)),
      tx
        .select()
        .from(cupMatches)
        .where(eq(cupMatches.competitionId, compId)),
      tx
        .select()
        .from(cupMatchGames)
        .where(eq(cupMatchGames.competitionId, compId))
        .orderBy(asc(cupMatchGames.gameNumber), asc(cupMatchGames.id)),
      tx
        .select()
        .from(cupVods)
        .where(eq(cupVods.competitionId, compId))
        .orderBy(desc(cupVods.createdAt), desc(cupVods.id)),
      tx
        .select({ total: count() })
        .from(cupVods)
        .where(inArray(cupVods.status, ["queued", "rendering"])),
      tx
        .select({
          slug: maps.slug,
          displayName: maps.displayName,
        })
        .from(maps)
        .where(
          and(
            eq(maps.isActive, true),
            sql`'duel' = ANY(${maps.gametypes})`,
          ),
        )
        .orderBy(asc(maps.slug)),
      tx
        .select({
          id: pickupMappools.id,
          slug: pickupMappools.slug,
          displayName: pickupMappools.displayName,
          mapSlugs: pickupMappools.mapSlugs,
        })
        .from(pickupMappools)
        .where(
          and(
            eq(pickupMappools.isActive, true),
            eq(pickupMappools.gametype, "duel"),
          ),
        )
        .orderBy(asc(pickupMappools.displayName)),
      tx
        .select({
          id: clipRenderPresets.id,
          slug: clipRenderPresets.slug,
          name: clipRenderPresets.name,
          isDefault: clipRenderPresets.isDefault,
        })
        .from(clipRenderPresets)
        .where(eq(clipRenderPresets.isActive, true))
        .orderBy(desc(clipRenderPresets.isDefault), asc(clipRenderPresets.slug)),
    ]);

    const settings = settingsRows[0];
    if (!settings) {
      return null;
    }

    const steamIds = [
      ...new Set(
        [
          ...regRows.map((r) => r.steamId),
          ...adminRows.map((a) => a.steamId),
          ...matchRows.flatMap((m) => [m.player1SteamId, m.player2SteamId]),
        ].filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];

    const serverIds = [
      ...new Set(
        matchRows
          .map((m) => m.serverId)
          .filter((id): id is number => typeof id === "number" && id > 0),
      ),
    ];

    const [playerRows, serverRows] = await Promise.all([
      steamIds.length > 0
        ? tx
            .select({
              steamId: players.steamId,
              latestName: players.latestName,
            })
            .from(players)
            .where(inArray(players.steamId, steamIds))
        : Promise.resolve([]),
      serverIds.length > 0
        ? tx
            .select({
              id: servers.id,
              name: servers.name,
            })
            .from(servers)
            .where(inArray(servers.id, serverIds))
        : Promise.resolve([]),
    ]);

    const nameBySteam = new Map(playerRows.map((p) => [p.steamId, p.latestName]));
    const serverNameById = new Map(serverRows.map((s) => [s.id, s.name]));

    const gamesByMatch = new Map<number, typeof gameRows>();
    for (const g of gameRows) {
      const list = gamesByMatch.get(g.cupMatchId) ?? [];
      list.push(g);
      gamesByMatch.set(g.cupMatchId, list);
    }

    const sortedMatches = [...matchRows].sort((a, b) => {
      const secDiff =
        (SECTION_ORDER[a.bracketSection] ?? 9) -
        (SECTION_ORDER[b.bracketSection] ?? 9);
      if (secDiff !== 0) return secDiff;
      if (a.roundNumber !== b.roundNumber) return a.roundNumber - b.roundNumber;
      return a.matchOrder - b.matchOrder;
    });

    const matchById = new Map(sortedMatches.map((m) => [m.id, m]));
    const activeCompVodCount = vodRows.filter(
      (v) => v.status === "queued" || v.status === "rendering",
    ).length;

    return {
      settings: {
        format: settings.format,
        checkInOpensAt: settings.checkInOpensAt,
        checkInClosesAt: settings.checkInClosesAt,
        minPlayers: settings.minPlayers,
        maxPlayers: settings.maxPlayers,
        seedingMode: settings.seedingMode,
        allowAnyMapAutoPull: settings.allowAnyMapAutoPull,
        hasThirdPlaceMatch: settings.hasThirdPlaceMatch,
        grandFinalReset: settings.grandFinalReset,
        bestOfRulesJson: settings.bestOfRulesJson,
        autoProvisionServers: settings.autoProvisionServers,
        bracketGeneratedAt: settings.bracketGeneratedAt,
      },
      registrations: regRows.map((r) => ({
        id: r.id,
        steamId: r.steamId,
        nameClean: nameBySteam.get(r.steamId) ?? r.steamId,
        status: r.status,
        wasWaitlisted: r.wasWaitlisted,
        seed: r.seed,
        seedOrdinalSnapshot: r.seedOrdinalSnapshot,
        seedRatingSnapshot: r.seedRatingSnapshot,
        seedRegionSnapshot: r.seedRegionSnapshot,
        registeredAt: r.registeredAt,
        checkedInAt: r.checkedInAt,
      })),
      admins: adminRows.map((a) => ({
        steamId: a.steamId,
        nameClean: nameBySteam.get(a.steamId) ?? a.steamId,
        addedBySteamId: a.addedBySteamId,
        createdAt: a.createdAt,
      })),
      discordChannels: channelRows,
      matches: sortedMatches.map((m) => ({
        id: m.id,
        matchKey: m.matchKey,
        bracketSection: m.bracketSection,
        roundNumber: m.roundNumber,
        matchOrder: m.matchOrder,
        stageLabel: m.stageLabel,
        bestOf: m.bestOf,
        status: m.status,
        player1SteamId: m.player1SteamId,
        player1Name: m.player1SteamId
          ? (nameBySteam.get(m.player1SteamId) ?? m.player1SteamId)
          : "TBD",
        player1Seed: m.player1Seed,
        player1Wins: m.player1Wins,
        player2SteamId: m.player2SteamId,
        player2Name: m.player2SteamId
          ? (nameBySteam.get(m.player2SteamId) ?? m.player2SteamId)
          : "TBD",
        player2Seed: m.player2Seed,
        player2Wins: m.player2Wins,
        winnerSteamId: m.winnerSteamId,
        loserSteamId: m.loserSteamId,
        isWalkover: m.isWalkover,
        manualOverride: m.manualOverride,
        adminNote: m.adminNote,
        nextWinnerMatchId: m.nextWinnerMatchId,
        nextWinnerSlot: m.nextWinnerSlot,
        nextLoserMatchId: m.nextLoserMatchId,
        nextLoserSlot: m.nextLoserSlot,
        serverId: m.serverId,
        serverName: m.serverId ? (serverNameById.get(m.serverId) ?? null) : null,
        serverProvisionedAt: m.serverProvisionedAt,
        externalVodUrl: m.externalVodUrl,
        games: (gamesByMatch.get(m.id) ?? []).map((g) => ({
          id: g.id,
          gameNumber: g.gameNumber,
          matchId: g.matchId,
          mapName: g.mapName,
          player1Score: g.player1Score,
          player2Score: g.player2Score,
          winnerSteamId: g.winnerSteamId,
          forfeit: g.forfeit,
          source: g.source,
          playedAt: g.playedAt,
        })),
      })),
      vods: vodRows.map((v) => {
        const parent = matchById.get(v.cupMatchId);
        const chapters = Array.isArray(v.chaptersJson) ? v.chaptersJson : [];
        return {
          id: v.id,
          cupMatchId: v.cupMatchId,
          matchKey: parent?.matchKey ?? `#${v.cupMatchId}`,
          stageLabel: parent?.stageLabel ?? "",
          povMode: v.povMode,
          povSteamId: v.povSteamId,
          tier: v.tier,
          codec: v.codec,
          presetId: v.presetId,
          includeTitleCards: v.includeTitleCards,
          sourceMatchIds: v.sourceMatchIds,
          status: v.status,
          progressPct: v.progressPct,
          stageText: v.stageText,
          errorText: v.errorText,
          r2Key: v.r2Key,
          fileSizeBytes: v.fileSizeBytes,
          durationSec: v.durationSec,
          chaptersText: chapters
            .filter(
              (c) =>
                typeof c?.timestamp === "string" &&
                typeof c?.title === "string" &&
                c.timestamp.trim().length > 0,
            )
            .map((c) => `${c.timestamp.trim()} ${c.title.trim()}`)
            .join("\n"),
          expiresAt: v.expiresAt,
          createdAt: v.createdAt,
          completedAt: v.completedAt,
        };
      }),
      maps: mapRows.map((m) => ({
        slug: m.slug,
        displayName: m.displayName || m.slug,
      })),
      pickupPools: poolRows.map((p) => ({
        id: p.id,
        slug: p.slug,
        displayName: p.displayName,
        mapSlugs: p.mapSlugs,
      })),
      presets: presetRows,
      activeGlobalVodCount: Number(globalVodRows[0]?.total ?? 0),
      activeCompVodCount,
    };
  });
}
