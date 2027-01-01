import { and, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  evaluateDuelEligibility,
  getProvisionalMatchThreshold,
  isTrackedDuelTimelimit,
  matchLogSchema,
  normalizeMapSlug,
  normalizeRegionSlug,
  resolveCleanPlayerName,
  type MatchLog,
  type UnrankedReason,
} from "@warfork-ranked/shared";
import {
  matches,
  matchParticipants,
  playerAliases,
  players,
  servers,
  xpEvents,
  type Database,
} from "@warfork-ranked/db";
import {
  applyDuelMatchRatingsForScopes,
  DEFAULT_SEASON_ID,
  isMapRegisteredForGametype,
  RATING_REGION_ADVISORY_LOCK_NAMESPACE,
  RATING_REPLAY_ADVISORY_LOCK_KEY,
  type AppliedPlayerRating,
  type ApplyDuelRatingResult,
} from "./applyDuelRating.js";
import { recalculateRegionRatingsTx } from "./replayRegion.js";
import { invalidateRatingsSnapshotCache } from "../http/snapshotCache.js";
import { resolveCanonicalSteamIds } from "../admin/mergePlayerAccounts.js";
import { matchIngestedMatchToCups } from "../competitions/cupMatchMatcher.js";
import { matchIngestedDmToCups } from "../competitions/cupDmMatcher.js";
import { serializeError, type Logger } from "../logger.js";
import {
  queryLeaderboardRanksForScope,
  type PlayerMatchRatingDelta,
  type ScopeDelta,
} from "./ranks.js";
import {
  evaluateAndPersistMatchAchievements,
  type UnlockedMatchAchievement,
} from "./achievements.js";
import {
  evaluateAndPersistMatchXp,
  recalculateXp,
  type PlayerMatchXpDelta,
} from "./xp.js";

export const MATCH_INGESTED_NOTIFY_CHANNEL = "warfork_match_ingested";

export interface IngestMatchOptions {
  demoFilename?: string | null;
  demoSizeBytes?: number | null;
  demoR2Key?: string | null;
  seasonId?: string;
  expectedServerSlug?: string;
  includeRankDeltas?: boolean;
  skipCupAutoPull?: boolean;
  matchCupFn?: typeof matchIngestedMatchToCups;
  matchCupDmFn?: typeof matchIngestedDmToCups;
  logger?: Logger;
}

export type IngestMatchResult =
  | {
      status: "skipped_duplicate";
      matchUuid: string;
      matchId: number;
    }
  | {
      status: "skipped_bot";
      matchUuid: string;
      matchId: null;
      region?: string;
      mapName?: string;
      unrankedReason: "bot_present";
    }
  | {
      status: "skipped_non_standard_timelimit";
      matchUuid: string;
      matchId: null;
      region?: string;
      mapName?: string;
      unrankedReason: "non_standard_timelimit";
    }
  | {
      status: "ingested";
      matchUuid: string;
      matchId: number;
      region?: string;
      mapName?: string;
      isRanked: boolean;
      unrankedReason: UnrankedReason | null;
      winnerTeam: number | null;
      demoFilename: string | null;
      ratingResult: ApplyDuelRatingResult | null;
      mapRatingResult?: ApplyDuelRatingResult | null;
      rankDeltas?: PlayerMatchRatingDelta[] | null;
      achievements?: UnlockedMatchAchievement[];
      xpDeltas?: PlayerMatchXpDelta[];
      outOfOrderReplayed?: boolean;
      hasUnsyncedSteamCountry?: boolean;
    };

/**
 * Determines the winning team index (0, 1, ...) or null for a draw.
 * Honors `forfeitWinnerTeam` when `forfeit === true` and `forfeitWinnerTeam`
 * matches a team present in `match.teams`. Returns null for malformed forfeits
 * with a missing or unknown winner team so they are never rated from raw score.
 */
export function determineWinnerTeam(match: MatchLog): number | null {
  if (match.forfeit) {
    if (
      match.forfeitWinnerTeam !== null &&
      match.teams.some((team) => team.teamIndex === match.forfeitWinnerTeam)
    ) {
      return match.forfeitWinnerTeam;
    }
    return null;
  }

  if (match.teams.length < 2) {
    return null;
  }

  const sortedTeams = [...match.teams].sort((a, b) => b.score - a.score);
  const top = sortedTeams[0];
  const second = sortedTeams[1];

  if (!top || !second) {
    return null;
  }

  if (top.score === second.score) {
    return null;
  }

  return top.teamIndex;
}

function toScopeDelta(
  scope: string,
  applied: AppliedPlayerRating,
  ranksBefore: ReadonlyMap<string, number>,
  ranksAfter: ReadonlyMap<string, number>,
): ScopeDelta {
  const provisionalThreshold = getProvisionalMatchThreshold(scope);
  const wasProvisional = applied.before.matchesPlayed < provisionalThreshold;
  const isProvisional = applied.after.isProvisional;
  const rankBefore = wasProvisional
    ? null
    : (ranksBefore.get(applied.steamId) ?? null);
  const rankAfter = isProvisional
    ? null
    : (ranksAfter.get(applied.steamId) ?? null);
  const rankDelta =
    rankBefore !== null && rankAfter !== null ? rankBefore - rankAfter : null;

  return {
    scope,
    provisionalThreshold,
    displayBefore: applied.displayBefore,
    displayAfter: applied.after.displayRating,
    displayDelta: applied.after.displayDelta,
    rankBefore,
    rankAfter,
    rankDelta,
    wasProvisional,
    isProvisional,
    matchesPlayedBefore: applied.before.matchesPlayed,
    matchesPlayedAfter: applied.after.matchesPlayed,
  };
}

/**
 * Validates and ingests a single match log into PostgreSQL inside a single
 * transaction. Handles idempotency, player/alias upserts, match + participant
 * persistence, and OpenSkill rating updates for eligible ranked matches.
 */
export async function ingestMatch(
  db: Database,
  rawPayload: unknown,
  options: IngestMatchOptions = {},
): Promise<IngestMatchResult> {
  const match = matchLogSchema.parse(rawPayload);
  if (
    options.expectedServerSlug &&
    match.serverSlug !== options.expectedServerSlug
  ) {
    throw new Error(
      `Match "${match.matchUuid}" serverSlug "${match.serverSlug}" does not match expected server "${options.expectedServerSlug}".`,
    );
  }

  if (match.gametype === "duel" && !isTrackedDuelTimelimit(match)) {
    return {
      status: "skipped_non_standard_timelimit",
      matchUuid: match.matchUuid,
      matchId: null,
      mapName: normalizeMapSlug(match.map),
      unrankedReason: "non_standard_timelimit",
    };
  }

  const seasonId = options.seasonId ?? DEFAULT_SEASON_ID;

  const startedAt = new Date(match.startedAt);
  const endedAt = new Date(match.endedAt);

  const resolvedDemoFilename =
    options.demoFilename !== undefined
      ? options.demoFilename
      : match.demoFilename;
  const resolvedDemoSizeBytes = options.demoSizeBytes ?? null;
  const resolvedDemoR2Key = options.demoR2Key ?? null;

  let needsXpReplay = false;
  const ingestResult: IngestMatchResult = await db.transaction(async (tx) => {
    // 1. Server resolution (needed for per-region lock and (server_id, match_uuid) uniqueness)
    const serverRows = await tx
      .select({ id: servers.id, region: servers.region })
      .from(servers)
      .where(eq(servers.slug, match.serverSlug))
      .limit(1);

    const server = serverRows[0];
    if (!server) {
      throw new Error(
        `Unknown serverSlug "${match.serverSlug}" for match "${match.matchUuid}". Seed the server before ingesting matches.`,
      );
    }

    const matchRegion =
      normalizeRegionSlug(server.region) ?? server.region.trim().toLowerCase();

    // 2. Lock ordering: global shared replay lock FIRST, then exclusive per-region lock SECOND.
    // This prevents concurrent rating lost-updates within a region while never deadlocking
    // against recalculateRatings()'s exclusive global lock.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock_shared(${RATING_REPLAY_ADVISORY_LOCK_KEY})`,
    );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${RATING_REGION_ADVISORY_LOCK_NAMESPACE}, hashtext(${matchRegion}))`,
    );

    // 3. Fast-path idempotency check scoped to (server_id, match_uuid)
    const existingMatch = await tx
      .select({ id: matches.id })
      .from(matches)
      .where(
        and(
          eq(matches.serverId, server.id),
          eq(matches.matchUuid, match.matchUuid),
        ),
      )
      .limit(1);

    if (existingMatch[0]) {
      return {
        status: "skipped_duplicate",
        matchUuid: match.matchUuid,
        matchId: existingMatch[0].id,
      };
    }

    // 3b. Resolve any merged alt SteamID64s to their canonical primary SteamID64
    // (preserving untouched `match` for `matches.rawJson` audit fidelity)
    const rawHumanSteamIds: string[] = [];
    for (const team of match.teams) {
      for (const p of team.players) {
        if (!p.isBot && p.steamId !== null) {
          rawHumanSteamIds.push(p.steamId);
        }
      }
    }
    const canonicalSteamMap = await resolveCanonicalSteamIds(
      tx,
      rawHumanSteamIds,
    );
    const resolvedMatch: MatchLog =
      canonicalSteamMap.size > 0
        ? {
            ...match,
            teams: match.teams.map((team) => ({
              ...team,
              players: team.players.map((p) =>
                !p.isBot && p.steamId !== null && canonicalSteamMap.has(p.steamId)
                  ? { ...p, steamId: canonicalSteamMap.get(p.steamId)! }
                  : p,
              ),
            })),
          }
        : match;

    // 4. Eligibility & outcome
    const eligibility = evaluateDuelEligibility(resolvedMatch);
    const winnerTeam = determineWinnerTeam(resolvedMatch);

    // 5. Upsert players & player_aliases for every human participant with valid SteamID64
    // in deterministic sorted order to prevent cross-region deadlocks (S5-09).
    const humanSteamIdSet = new Set<string>();
    const sortedHumanParticipants: Array<{
      steamId: string;
      rawName: string;
      cleanName: string;
    }> = [];
    for (const team of resolvedMatch.teams) {
      for (const participant of team.players) {
        if (participant.isBot || participant.steamId === null) {
          continue;
        }
        humanSteamIdSet.add(participant.steamId);
        sortedHumanParticipants.push({
          steamId: participant.steamId,
          rawName: participant.rawName,
          cleanName: resolveCleanPlayerName(participant.rawName),
        });
      }
    }
    sortedHumanParticipants.sort(
      (a, b) =>
        a.steamId.localeCompare(b.steamId) ||
        a.rawName.localeCompare(b.rawName),
    );
    for (const participant of sortedHumanParticipants) {
      await tx
        .insert(players)
        .values({
          steamId: participant.steamId,
          latestName: participant.cleanName,
          latestNameRaw: participant.rawName,
          firstSeenAt: startedAt,
          lastSeenAt: endedAt,
        })
        .onConflictDoUpdate({
          target: players.steamId,
          set: {
            latestName: sql`CASE WHEN excluded.last_seen_at >= ${players.lastSeenAt} THEN excluded.latest_name ELSE ${players.latestName} END`,
            latestNameRaw: sql`CASE WHEN excluded.last_seen_at >= ${players.lastSeenAt} THEN excluded.latest_name_raw ELSE ${players.latestNameRaw} END`,
            firstSeenAt: sql`LEAST(${players.firstSeenAt}, excluded.first_seen_at)`,
            lastSeenAt: sql`GREATEST(${players.lastSeenAt}, excluded.last_seen_at)`,
          },
        });

      await tx
        .insert(playerAliases)
        .values({
          steamId: participant.steamId,
          name: participant.cleanName,
          nameRaw: participant.rawName,
          firstUsedAt: startedAt,
          lastUsedAt: endedAt,
        })
        .onConflictDoUpdate({
          target: [playerAliases.steamId, playerAliases.nameRaw],
          set: {
            name: participant.cleanName,
            firstUsedAt: sql`LEAST(${playerAliases.firstUsedAt}, excluded.first_used_at)`,
            lastUsedAt: sql`GREATEST(${playerAliases.lastUsedAt}, excluded.last_used_at)`,
          },
        });
    }

    // 6. Atomic insert into matches with ON CONFLICT DO NOTHING on (server_id, match_uuid)
    const insertedMatches = await tx
      .insert(matches)
      .values({
        matchUuid: match.matchUuid,
        serverId: server.id,
        region: matchRegion,
        gametype: match.gametype,
        gametypeVariant: match.gametypeVariant,
        mapName: match.map.toLowerCase(),
        startedAt,
        endedAt,
        durationSeconds: match.durationSeconds,
        overtimeSeconds: match.overtimeSeconds,
        forfeit: match.forfeit,
        winnerTeam,
        isRanked: eligibility.isRanked,
        unrankedReason: eligibility.unrankedReason,
        demoFilename: resolvedDemoFilename,
        demoR2Key: resolvedDemoR2Key,
        demoSizeBytes: resolvedDemoSizeBytes,
        clips: match.clips,
        rawJson: match,
      })
      .onConflictDoNothing({
        target: [matches.serverId, matches.matchUuid],
      })
      .returning({ id: matches.id });

    const insertedMatch = insertedMatches[0];
    if (!insertedMatch) {
      const concurrentExisting = await tx
        .select({ id: matches.id })
        .from(matches)
        .where(
          and(
            eq(matches.serverId, server.id),
            eq(matches.matchUuid, match.matchUuid),
          ),
        )
        .limit(1);
      if (concurrentExisting[0]) {
        return {
          status: "skipped_duplicate",
          matchUuid: match.matchUuid,
          matchId: concurrentExisting[0].id,
        };
      }
      throw new Error(`Failed to insert match "${match.matchUuid}"`);
    }

    const participantRows = resolvedMatch.teams.flatMap((team) =>
      team.players.map((player) => ({
        matchId: insertedMatch.id,
        steamId: !player.isBot && player.steamId !== null ? player.steamId : null,
        teamIndex: team.teamIndex,
        nameClean: resolveCleanPlayerName(player.rawName),
        nameRaw: player.rawName,
        isBot: player.isBot,
        score: player.score,
        frags: player.frags,
        deaths: player.deaths,
        suicides: player.suicides,
        damageGiven: player.damageGiven,
        damageTaken: player.damageTaken,
        healthTaken: player.healthTaken,
        armorTaken: player.armorTaken,
        itemsJson: player.items,
        weaponsJson: player.weapons,
        highlightsJson: player.highlights ?? null,
      })),
    );

    if (participantRows.length > 0) {
      await tx.insert(matchParticipants).values(participantRows);
    }

    // 7. OpenSkill rating update (only when eligible ranked Duel)
    let ratingResult: ApplyDuelRatingResult | null = null;
    let mapRatingResult: ApplyDuelRatingResult | null = null;
    let rankDeltas: PlayerMatchRatingDelta[] | null = null;
    let unlockedAchievements: UnlockedMatchAchievement[] = [];
    let xpDeltas: PlayerMatchXpDelta[] = [];
    let outOfOrderReplayed = false;
    const normalizedMap = normalizeMapSlug(match.map);

    if (eligibility.isRanked) {
      const sortedTeams = [...resolvedMatch.teams].sort(
        (a, b) => a.teamIndex - b.teamIndex,
      );
      const team0 = sortedTeams[0];
      const team1 = sortedTeams[1];
      const player0 = team0?.players[0];
      const player1 = team1?.players[0];

      if (
        !team0 ||
        !team1 ||
        !player0 ||
        !player1 ||
        player0.steamId === null ||
        player1.steamId === null
      ) {
        throw new Error(
          `Ranked match "${match.matchUuid}" is missing valid Duel team participants`,
        );
      }

      const includeRankDeltas = options.includeRankDeltas === true;
      const steamIds = [player0.steamId, player1.steamId];
      const mapRegistered = await isMapRegisteredForGametype(
        tx,
        normalizedMap,
        match.gametype,
      );
      const newerRegionMatches = await tx
        .select({ id: matches.id })
        .from(matches)
        .where(
          and(
            eq(matches.gametype, match.gametype),
            eq(matches.region, matchRegion),
            eq(matches.isRanked, true),
            eq(matches.isHidden, false),
            ne(matches.id, insertedMatch.id),
            gt(matches.endedAt, endedAt),
          ),
        )
        .limit(1);

      let dualResult;
      let ranksBeforeOverall: Map<string, number>;
      let ranksBeforeMap: Map<string, number>;
      let ranksAfterOverall: Map<string, number>;
      let ranksAfterMap: Map<string, number>;

      if (newerRegionMatches.length > 0) {
        const replay = await recalculateRegionRatingsTx(tx, {
          gametype: match.gametype,
          seasonId,
          region: matchRegion,
          targetMatchId: insertedMatch.id,
          captureTargetRanksBefore: includeRankDeltas,
          captureTargetRanksAfter: true,
        });
        outOfOrderReplayed = true;
        options.logger?.warn("match_ingested_out_of_order_replayed", {
          matchId: insertedMatch.id,
          matchUuid: match.matchUuid,
          region: matchRegion,
          gametype: match.gametype,
          endedAt: endedAt.toISOString(),
          matchesReplayed: replay.matchesReplayed,
        });
        if (!replay.targetResult) {
          throw new Error(
            `Scoped regional replay did not produce rating result for match id=${insertedMatch.id}`,
          );
        }
        dualResult = replay.targetResult;
        ranksBeforeOverall = replay.targetRanksBeforeOverall;
        ranksBeforeMap = replay.targetRanksBeforeMap;
        ranksAfterOverall = replay.targetRanksAfterOverall;
        ranksAfterMap = replay.targetRanksAfterMap;
      } else {
        ranksBeforeOverall = includeRankDeltas
          ? await queryLeaderboardRanksForScope(tx, {
              gametype: match.gametype,
              seasonId,
              region: matchRegion,
              mapName: ALL_MAPS_SCOPE,
              steamIds,
            })
          : new Map<string, number>();
        ranksBeforeMap =
          includeRankDeltas && mapRegistered
            ? await queryLeaderboardRanksForScope(tx, {
                gametype: match.gametype,
                seasonId,
                region: matchRegion,
                mapName: normalizedMap,
                steamIds,
              })
            : new Map<string, number>();

        dualResult = await applyDuelMatchRatingsForScopes(tx, {
          matchId: insertedMatch.id,
          gametype: match.gametype,
          region: matchRegion,
          matchMapName: normalizedMap,
          isMapRegistered: mapRegistered,
          seasonId,
          endedAt,
          winnerTeam,
          team0SteamId: player0.steamId,
          team1SteamId: player1.steamId,
          team0Index: team0.teamIndex,
          team1Index: team1.teamIndex,
        });

        ranksAfterOverall = await queryLeaderboardRanksForScope(tx, {
          gametype: match.gametype,
          seasonId,
          region: matchRegion,
          mapName: ALL_MAPS_SCOPE,
          steamIds,
        });
        ranksAfterMap =
          dualResult.map !== null
            ? await queryLeaderboardRanksForScope(tx, {
                gametype: match.gametype,
                seasonId,
                region: matchRegion,
                mapName: normalizedMap,
                steamIds,
              })
            : new Map<string, number>();
      }
      ratingResult = dualResult.overall;
      mapRatingResult = dualResult.map;

      const p0Clean = resolveCleanPlayerName(player0.rawName);
      const p1Clean = resolveCleanPlayerName(player1.rawName);

      unlockedAchievements = await evaluateAndPersistMatchAchievements(tx, {
        matchId: insertedMatch.id,
        gametype: match.gametype,
        seasonId,
        region: matchRegion,
        mapName: normalizedMap,
        isMapRegistered: mapRegistered,
        endedAt,
        durationSeconds: match.durationSeconds,
        overtimeSeconds: match.overtimeSeconds,
        forfeit: match.forfeit,
        winnerTeam,
        player0: {
          steamId: player0.steamId,
          teamIndex: team0.teamIndex,
          rawName: player0.rawName,
          cleanName: p0Clean,
          score: player0.score,
          frags: player0.frags,
          deaths: player0.deaths,
          suicides: player0.suicides,
          damageGiven: player0.damageGiven,
          damageTaken: player0.damageTaken,
          items: player0.items,
          weapons: player0.weapons,
          highlights: player0.highlights ?? null,
        },
        player1: {
          steamId: player1.steamId,
          teamIndex: team1.teamIndex,
          rawName: player1.rawName,
          cleanName: p1Clean,
          score: player1.score,
          frags: player1.frags,
          deaths: player1.deaths,
          suicides: player1.suicides,
          damageGiven: player1.damageGiven,
          damageTaken: player1.damageTaken,
          items: player1.items,
          weapons: player1.weapons,
          highlights: player1.highlights ?? null,
        },
        overallRatingResult: dualResult.overall,
        mapRatingResult: dualResult.map,
        ranksAfterOverall,
        ranksAfterMap,
      });

      const newerPlayerMatches =
        newerRegionMatches.length > 0
          ? []
          : await tx
              .select({ id: matches.id })
              .from(matchParticipants)
              .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
              .where(
                and(
                  inArray(matchParticipants.steamId, steamIds),
                  eq(matches.gametype, match.gametype),
                  eq(matches.isRanked, true),
                  eq(matches.isHidden, false),
                  ne(matches.id, insertedMatch.id),
                  gt(matches.endedAt, endedAt),
                ),
              )
              .limit(1);

      const newerPlayerXpEvents =
        newerRegionMatches.length > 0 || newerPlayerMatches.length > 0
          ? []
          : await tx
              .select({ id: xpEvents.id })
              .from(xpEvents)
              .where(
                and(
                  inArray(xpEvents.steamId, steamIds),
                  or(
                    gt(xpEvents.awardedAt, endedAt),
                    and(
                      eq(xpEvents.awardedAt, endedAt),
                      ne(xpEvents.sourceType, "match"),
                    ),
                  ),
                ),
              )
              .limit(1);

      const isOutOfOrderForXp =
        newerRegionMatches.length > 0 ||
        newerPlayerMatches.length > 0 ||
        newerPlayerXpEvents.length > 0;

      if (isOutOfOrderForXp) {
        // Defer to a full chronological `recalculateXp()` replay right after
        // this transaction commits (releasing the shared replay lock first so
        // acquiring the exclusive replay lock cannot deadlock).
        needsXpReplay = true;
      } else {
        xpDeltas = await evaluateAndPersistMatchXp(tx, {
          matchId: insertedMatch.id,
          gametype: match.gametype,
          mapName: normalizedMap,
          endedAt,
          overtimeSeconds: match.overtimeSeconds,
          forfeit: match.forfeit,
          winnerTeam,
          player0: {
            steamId: player0.steamId,
            teamIndex: team0.teamIndex,
            rawName: player0.rawName,
            cleanName: p0Clean,
            score: player0.score,
            frags: player0.frags,
            highlights: player0.highlights ?? null,
          },
          player1: {
            steamId: player1.steamId,
            teamIndex: team1.teamIndex,
            rawName: player1.rawName,
            cleanName: p1Clean,
            score: player1.score,
            frags: player1.frags,
            highlights: player1.highlights ?? null,
          },
          overallRatingResult: dualResult.overall,
          unlockedAchievements,
        });
      }

      if (includeRankDeltas) {
        rankDeltas = [
          {
            steamId: player0.steamId,
            rawName: player0.rawName,
            cleanName: p0Clean,
            teamIndex: team0.teamIndex,
            score: player0.score,
            overall: toScopeDelta(
              ALL_MAPS_SCOPE,
              dualResult.overall.playerA,
              ranksBeforeOverall,
              ranksAfterOverall,
            ),
            map: dualResult.map
              ? toScopeDelta(
                  normalizedMap,
                  dualResult.map.playerA,
                  ranksBeforeMap,
                  ranksAfterMap,
                )
              : null,
          },
          {
            steamId: player1.steamId,
            rawName: player1.rawName,
            cleanName: p1Clean,
            teamIndex: team1.teamIndex,
            score: player1.score,
            overall: toScopeDelta(
              ALL_MAPS_SCOPE,
              dualResult.overall.playerB,
              ranksBeforeOverall,
              ranksAfterOverall,
            ),
            map: dualResult.map
              ? toScopeDelta(
                  normalizedMap,
                  dualResult.map.playerB,
                  ranksBeforeMap,
                  ranksAfterMap,
                )
              : null,
          },
        ];
      }
    }

    let hasUnsyncedSteamCountry = false;
    if (humanSteamIdSet.size > 0) {
      const unsyncedRows = await tx
        .select({ steamId: players.steamId })
        .from(players)
        .where(
          and(
            inArray(players.steamId, [...humanSteamIdSet]),
            isNull(players.steamCountrySyncedAt),
          ),
        )
        .limit(1);
      hasUnsyncedSteamCountry = unsyncedRows.length > 0;
    }

    const notifyPayload = JSON.stringify({
      matchId: insertedMatch.id,
      region: matchRegion,
      gametype: match.gametype,
    });
    await tx.execute(
      sql`SELECT pg_notify(${MATCH_INGESTED_NOTIFY_CHANNEL}, ${notifyPayload})`,
    );

    return {
      status: "ingested",
      matchUuid: match.matchUuid,
      matchId: insertedMatch.id,
      region: matchRegion,
      mapName: normalizedMap,
      isRanked: eligibility.isRanked,
      unrankedReason: eligibility.unrankedReason,
      winnerTeam,
      demoFilename: resolvedDemoFilename,
      ratingResult,
      mapRatingResult,
      rankDeltas,
      achievements: unlockedAchievements,
      xpDeltas,
      outOfOrderReplayed,
      hasUnsyncedSteamCountry,
    };
  });

  if (ingestResult.status === "ingested") {
    if (needsXpReplay) {
      let lastXpErr: unknown = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const xpReplay = await recalculateXp(db, {
            gametype: match.gametype,
            seasonId,
            targetMatchId: ingestResult.matchId,
          });
          ingestResult.xpDeltas = xpReplay.targetMatchXpDeltas ?? [];
          lastXpErr = null;
          break;
        } catch (err: unknown) {
          lastXpErr = err;
          options.logger?.error("post_commit_xp_replay_error", {
            matchId: ingestResult.matchId,
            attempt,
            error: serializeError(err),
          });
        }
      }
      if (lastXpErr) {
        options.logger?.error("post_commit_xp_replay_exhausted", {
          matchId: ingestResult.matchId,
          error: serializeError(lastXpErr),
        });
      }
    }
    // Invalidate all regional snapshot caches so global XP updates propagate across regions (S5-15)
    invalidateRatingsSnapshotCache();
    if (
      ingestResult.winnerTeam !== null &&
      match.gametype === "duel" &&
      ingestResult.unrankedReason !== "bot_present" &&
      options.skipCupAutoPull !== true
    ) {
      const matchCupFn = options.matchCupFn ?? matchIngestedMatchToCups;
      try {
        await matchCupFn(db, ingestResult.matchId, { logger: options.logger });
      } catch (err: unknown) {
        options.logger?.error("cup_match_auto_pull_error", {
          matchId: ingestResult.matchId,
          error: serializeError(err),
        });
      }
    } else if (match.gametype === "dm" && options.skipCupAutoPull !== true) {
      const matchCupDmFn = options.matchCupDmFn ?? matchIngestedDmToCups;
      try {
        await matchCupDmFn(db, ingestResult.matchId, {
          logger: options.logger,
        });
      } catch (err: unknown) {
        options.logger?.error("cup_dm_auto_pull_error", {
          matchId: ingestResult.matchId,
          error: serializeError(err),
        });
      }
    }
  }

  return ingestResult;
}

export {
  applyDuelMatchRating,
  applyDuelMatchRatingsForScopes,
  DEFAULT_SEASON_ID,
  isMapRegisteredForGametype,
  resolveDuelOutcome,
  type AppliedPlayerRating,
  type ApplyDuelRatingParams,
  type ApplyDuelRatingResult,
  type DbTransaction,
  type DualScopeDuelRatingResult,
} from "./applyDuelRating.js";
