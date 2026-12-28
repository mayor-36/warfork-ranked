import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import {
  discordChannelConfigs,
  discordFeedDeliveries,
  maps,
  matches,
  matchParticipants,
  pickupActivePlayers,
  pickupMatches,
  pickupMatchPlayers,
  playerRatings,
  ratingHistory,
  servers,
  type Database,
  type PickupMatch,
  type PickupMatchPlayer,
} from "@warfork-ranked/db";
import {
  ALL_MAPS_SCOPE,
  getProvisionalMatchThreshold,
  type UnrankedReason,
} from "@warfork-ranked/shared";
import type { BotEnv } from "../env.js";
import {
  loadSlurContext,
  resolveBotPlayerNames,
  resolveMapThumbnailUrl,
  resolvePlayerContexts,
} from "./playerContext.js";

export const MATCH_INGESTED_NOTIFY_CHANNEL = "warfork_match_ingested";

const NOT_ACTIVELY_BANNED_SQL = sql`NOT EXISTS (
  SELECT 1
  FROM player_bans pb
  WHERE pb.steam_id = ${playerRatings.steamId}
    AND pb.revoked_at IS NULL
    AND (pb.expires_at IS NULL OR pb.expires_at > NOW())
)`;

export interface LeaderboardRankRow {
  steamId: string;
  displayRating: number;
  wins: number;
  isProvisional: boolean;
}

export interface PlayerMatchRankSummary {
  rankBefore: number | null;
  rankAfter: number | null;
  rankDelta: number | null;
  wasProvisional: boolean;
  isProvisional: boolean;
  label: string;
}

export interface MatchResultParticipantView {
  steamId: string | null;
  teamIndex: number;
  escapedDisplayName: string;
  score: number;
  frags: number;
  deaths: number;
  damageGiven: number;
  ratingBefore: number | null;
  ratingAfter: number | null;
  ratingDelta: number | null;
  rankSummary: PlayerMatchRankSummary | null;
}

export interface MatchResultView {
  matchId: number;
  region: string;
  gametype: string;
  mapSlug: string;
  mapDisplayName: string;
  mapThumbnailUrl: string;
  serverName: string;
  durationSeconds: number;
  overtimeSeconds: number;
  forfeit: boolean;
  winnerTeam: number | null;
  isRanked: boolean;
  unrankedReason: UnrankedReason | string | null;
  endedAt: Date;
  matchUrl: string;
  demoUrl: string | null;
  participants: MatchResultParticipantView[];
}

function computeRankMap(rows: readonly LeaderboardRankRow[]): Map<string, number> {
  const eligible = rows
    .filter((row) => !row.isProvisional)
    .sort(
      (a, b) =>
        b.displayRating - a.displayRating ||
        b.wins - a.wins ||
        a.steamId.localeCompare(b.steamId),
    );
  const out = new Map<string, number>();
  eligible.forEach((row, idx) => {
    out.set(row.steamId, idx + 1);
  });
  return out;
}

export function formatRankSummaryLabel(params: {
  rankBefore: number | null;
  rankAfter: number | null;
  wasProvisional: boolean;
  isProvisional: boolean;
}): string {
  if (params.isProvisional) {
    return "Provisional";
  }
  if (params.rankAfter === null) {
    return "Unranked";
  }
  if (params.wasProvisional || params.rankBefore === null) {
    return `Rank #${params.rankAfter} (Placed!)`;
  }
  const delta = params.rankBefore - params.rankAfter;
  if (delta > 0) {
    return `#${params.rankBefore} → #${params.rankAfter} (▲${delta})`;
  }
  if (delta < 0) {
    return `#${params.rankBefore} → #${params.rankAfter} (▼${Math.abs(delta)})`;
  }
  return `#${params.rankAfter} (—)`;
}

/**
 * Pure helper computing post-match and reconstructed pre-match overall regional
 * ranks for match participants using the exact same ordering as leaderboards
 * (`displayRating DESC, wins DESC, steamId ASC`, non-provisional).
 */
export function computePostAndPreMatchRanks(params: {
  regionalRows: readonly LeaderboardRankRow[];
  participants: ReadonlyArray<{
    steamId: string;
    didWin: boolean;
    displayBefore: number | null;
    matchesPlayedAfter: number | null;
    isProvisionalAfter: boolean | null;
  }>;
  provisionalThreshold?: number;
}): Map<string, PlayerMatchRankSummary> {
  const threshold =
    params.provisionalThreshold ?? getProvisionalMatchThreshold(ALL_MAPS_SCOPE);
  const afterRankMap = computeRankMap(params.regionalRows);

  // Reconstruct pre-match regional snapshot by reverting the match participants
  const participantBySteam = new Map(
    params.participants.map((p) => [p.steamId, p]),
  );
  const beforeRows: LeaderboardRankRow[] = params.regionalRows.map((row) => {
    const part = participantBySteam.get(row.steamId);
    if (!part || part.displayBefore === null) {
      return row;
    }
    const matchesBefore =
      part.matchesPlayedAfter !== null
        ? Math.max(0, part.matchesPlayedAfter - 1)
        : row.isProvisional
          ? 0
          : threshold;
    return {
      steamId: row.steamId,
      displayRating: part.displayBefore,
      wins: Math.max(0, row.wins - (part.didWin ? 1 : 0)),
      isProvisional: matchesBefore < threshold,
    };
  });
  const beforeRankMap = computeRankMap(beforeRows);

  const result = new Map<string, PlayerMatchRankSummary>();
  for (const part of params.participants) {
    const isProvisional = part.isProvisionalAfter ?? true;
    const matchesBefore =
      part.matchesPlayedAfter !== null
        ? Math.max(0, part.matchesPlayedAfter - 1)
        : 0;
    const wasProvisional =
      part.displayBefore === null ? true : matchesBefore < threshold;
    const rankAfter = isProvisional
      ? null
      : (afterRankMap.get(part.steamId) ?? null);
    const rankBefore = wasProvisional
      ? null
      : (beforeRankMap.get(part.steamId) ?? null);
    const rankDelta =
      rankBefore !== null && rankAfter !== null ? rankBefore - rankAfter : null;

    result.set(part.steamId, {
      rankBefore,
      rankAfter,
      rankDelta,
      wasProvisional,
      isProvisional,
      label: formatRankSummaryLabel({
        rankBefore,
        rankAfter,
        wasProvisional,
        isProvisional,
      }),
    });
  }

  return result;
}

export type CorrelateMatchResult =
  | { matched: false }
  | {
      matched: true;
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
    };

/**
 * Attempts to correlate an ingested Duel match (`is_hidden = false`, 2 human
 * SteamIDs, no bots) with an active pickup in the same region whose started_at
 * is <= match.ended_at and whose 2 linked SteamIDs match the 2 participants.
 *
 * Atomically marks the pickup `completed`, links `match_id`, releases the
 * server reservation, and pre-records `discord_feed_deliveries` for every
 * originating pickup channel so `mode = 'both'` channels never get duplicate
 * Ranked Match Feed embeds.
 */
export async function correlateMatchToPickup(
  db: Database,
  matchId: number,
): Promise<CorrelateMatchResult> {
  const matchRows = await db
    .select()
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);

  const match = matchRows[0];
  if (
    !match ||
    match.gametype !== "duel" ||
    match.isHidden ||
    match.unrankedReason === "bot_present"
  ) {
    return { matched: false };
  }

  const participants = await db
    .select({
      steamId: matchParticipants.steamId,
      isBot: matchParticipants.isBot,
    })
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, matchId));

  if (participants.some((p) => p.isBot)) {
    return { matched: false };
  }
  const humanSteamIds = Array.from(
    new Set(
      participants
        .map((p) => p.steamId)
        .filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  );
  if (humanSteamIds.length !== 2) {
    return { matched: false };
  }

  const [steam0, steam1] = humanSteamIds as [string, string];

  return db.transaction(async (tx) => {
    // Guard against re-correlating an already-linked match
    const alreadyLinked = await tx
      .select({ id: pickupMatches.id })
      .from(pickupMatches)
      .where(eq(pickupMatches.matchId, matchId))
      .limit(1);
    if (alreadyLinked.length > 0) {
      return { matched: false as const };
    }

    const maxPickupStartedAt = new Date(match.startedAt.getTime() + 60_000);
    const activeCandidates = await tx
      .select()
      .from(pickupMatches)
      .where(
        and(
          eq(pickupMatches.status, "active"),
          eq(pickupMatches.gametype, "duel"),
          eq(pickupMatches.region, match.region),
          isNull(pickupMatches.matchId),
          lte(pickupMatches.startedAt, match.endedAt),
          lte(pickupMatches.startedAt, maxPickupStartedAt),
        ),
      )
      .orderBy(
        sql`CASE WHEN ${pickupMatches.serverId} = ${match.serverId} THEN 0 ELSE 1 END ASC`,
        desc(pickupMatches.startedAt),
      )
      .for("update");

    if (activeCandidates.length === 0) {
      return { matched: false as const };
    }

    const candidateIds = activeCandidates.map((c) => c.id);
    const allPickupPlayers = await tx
      .select()
      .from(pickupMatchPlayers)
      .where(inArray(pickupMatchPlayers.pickupMatchId, candidateIds))
      .orderBy(asc(pickupMatchPlayers.teamIndex));

    const playersByPickup = new Map<number, PickupMatchPlayer[]>();
    for (const pp of allPickupPlayers) {
      const list = playersByPickup.get(pp.pickupMatchId) ?? [];
      list.push(pp);
      playersByPickup.set(pp.pickupMatchId, list);
    }

    let chosenPickup: PickupMatch | null = null;
    let chosenPlayers: PickupMatchPlayer[] = [];
    for (const candidate of activeCandidates) {
      const pList = playersByPickup.get(candidate.id) ?? [];
      if (pList.length !== 2) {
        continue;
      }
      const pSteamSet = new Set(pList.map((p) => p.steamId));
      if (pSteamSet.has(steam0) && pSteamSet.has(steam1)) {
        chosenPickup = candidate;
        chosenPlayers = pList;
        break;
      }
    }

    if (!chosenPickup) {
      return { matched: false as const };
    }

    const now = new Date();
    const [updatedPickup] = await tx
      .update(pickupMatches)
      .set({
        status: "completed",
        matchId: match.id,
        completedAt: match.endedAt,
        resultDeliveredAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(pickupMatches.id, chosenPickup.id),
          eq(pickupMatches.status, "active"),
          isNull(pickupMatches.matchId),
        ),
      )
      .returning();

    if (!updatedPickup) {
      return { matched: false as const };
    }

    await tx
      .delete(pickupActivePlayers)
      .where(eq(pickupActivePlayers.pickupMatchId, chosenPickup.id));

    // Deduplicate against Ranked Match Feed for any pickup origin channel
    const uniqueOriginChannels = Array.from(
      new Set(updatedPickup.originChannelsJson.map((o) => o.channelId)),
    );
    if (uniqueOriginChannels.length > 0) {
      await tx
        .insert(discordFeedDeliveries)
        .values(
          uniqueOriginChannels.map((channelId) => ({
            channelId,
            matchId: match.id,
            deliveredAt: now,
            deliveryStatus: "delivered",
            updatedAt: now,
          })),
        )
        .onConflictDoNothing();
    }

    return {
      matched: true as const,
      pickup: updatedPickup,
      players: chosenPlayers,
    };
  });
}

export async function findPendingPickupResultForMatch(
  db: Database,
  matchId: number,
): Promise<PickupMatch | null> {
  const rows = await db
    .select()
    .from(pickupMatches)
    .where(
      and(
        eq(pickupMatches.matchId, matchId),
        eq(pickupMatches.status, "completed"),
        isNull(pickupMatches.resultDeliveredAt),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function markPickupResultDelivered(
  db: Database,
  pickupId: number,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(pickupMatches)
    .set({
      resultDeliveredAt: now,
      updatedAt: now,
    })
    .where(eq(pickupMatches.id, pickupId));
}

/**
 * Loads full display data for a Match Result Embed (used for both Pickup
 * completion embeds and Ranked Match Feed embeds). Returns `null` if the match
 * does not exist, is hidden, is not Duel, or contains bots.
 */
export async function loadMatchResultView(
  db: Database,
  matchId: number,
  env: Pick<BotEnv, "publicSiteUrl" | "r2PublicBaseUrl">,
): Promise<MatchResultView | null> {
  const matchRows = await db
    .select({
      id: matches.id,
      region: matches.region,
      gametype: matches.gametype,
      mapName: matches.mapName,
      durationSeconds: matches.durationSeconds,
      overtimeSeconds: matches.overtimeSeconds,
      forfeit: matches.forfeit,
      winnerTeam: matches.winnerTeam,
      isRanked: matches.isRanked,
      unrankedReason: matches.unrankedReason,
      isHidden: matches.isHidden,
      demoR2Key: matches.demoR2Key,
      endedAt: matches.endedAt,
      serverName: servers.name,
      mapDisplayName: maps.displayName,
      mapThumbnailR2Key: maps.thumbnailR2Key,
    })
    .from(matches)
    .leftJoin(servers, eq(matches.serverId, servers.id))
    .leftJoin(maps, eq(maps.slug, matches.mapName))
    .where(eq(matches.id, matchId))
    .limit(1);

  const match = matchRows[0];
  if (
    !match ||
    match.isHidden ||
    match.gametype !== "duel" ||
    match.unrankedReason === "bot_present"
  ) {
    return null;
  }

  const participantRows = await db
    .select()
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, matchId))
    .orderBy(asc(matchParticipants.teamIndex), asc(matchParticipants.id));

  if (
    participantRows.length === 0 ||
    participantRows.some((p) => p.isBot)
  ) {
    return null;
  }

  const steamIds = participantRows
    .map((p) => p.steamId)
    .filter((s): s is string => typeof s === "string" && s.length > 0);

  const [historyRows, currentRatingRows, regionalLeaderboardRows] =
    await Promise.all([
      steamIds.length > 0
        ? db
            .select()
            .from(ratingHistory)
            .where(
              and(
                eq(ratingHistory.matchId, matchId),
                eq(ratingHistory.gametype, "duel"),
                eq(ratingHistory.seasonId, "all-time"),
                eq(ratingHistory.region, match.region),
                eq(ratingHistory.mapName, ALL_MAPS_SCOPE),
              ),
            )
        : Promise.resolve([]),
      steamIds.length > 0
        ? db
            .select({
              steamId: playerRatings.steamId,
              displayRating: playerRatings.displayRating,
              wins: playerRatings.wins,
              matchesPlayed: playerRatings.matchesPlayed,
              isProvisional: playerRatings.isProvisional,
            })
            .from(playerRatings)
            .where(
              and(
                inArray(playerRatings.steamId, steamIds),
                eq(playerRatings.gametype, "duel"),
                eq(playerRatings.seasonId, "all-time"),
                eq(playerRatings.region, match.region),
                eq(playerRatings.mapName, ALL_MAPS_SCOPE),
              ),
            )
        : Promise.resolve([]),
      match.isRanked
        ? db
            .select({
              steamId: playerRatings.steamId,
              displayRating: playerRatings.displayRating,
              wins: playerRatings.wins,
              isProvisional: playerRatings.isProvisional,
            })
            .from(playerRatings)
            .where(
              and(
                eq(playerRatings.gametype, "duel"),
                eq(playerRatings.seasonId, "all-time"),
                eq(playerRatings.region, match.region),
                eq(playerRatings.mapName, ALL_MAPS_SCOPE),
                NOT_ACTIVELY_BANNED_SQL,
              ),
            )
        : Promise.resolve([]),
    ]);

  const playerContexts = await resolvePlayerContexts(db, steamIds, {
    region: match.region,
  });

  const historyBySteam = new Map(historyRows.map((h) => [h.steamId, h]));
  const currentRatingBySteam = new Map(
    currentRatingRows.map((r) => [r.steamId, r]),
  );

  const rankSummaries = match.isRanked
    ? computePostAndPreMatchRanks({
        regionalRows: regionalLeaderboardRows,
        participants: participantRows
          .filter((p): p is typeof p & { steamId: string } => p.steamId !== null)
          .map((p) => {
            const hist = historyBySteam.get(p.steamId);
            const curr = currentRatingBySteam.get(p.steamId);
            return {
              steamId: p.steamId,
              didWin:
                match.winnerTeam !== null && p.teamIndex === match.winnerTeam,
              displayBefore: hist?.displayBefore ?? null,
              matchesPlayedAfter: curr?.matchesPlayed ?? null,
              isProvisionalAfter: curr?.isProvisional ?? null,
            };
          }),
      })
    : new Map<string, PlayerMatchRankSummary>();

  const hasUnlinked = participantRows.some((p) => !p.steamId);
  const slurCtx = hasUnlinked ? await loadSlurContext(db) : null;

  const participants: MatchResultParticipantView[] = participantRows.map((p) => {
    const ctx = p.steamId ? playerContexts.get(p.steamId) : undefined;
    const hist = p.steamId ? historyBySteam.get(p.steamId) : undefined;
    const rankSummary = p.steamId
      ? (rankSummaries.get(p.steamId) ?? null)
      : null;

    let escapedDisplayName = ctx?.escapedDisplayName;
    if (!escapedDisplayName) {
      const resolved = resolveBotPlayerNames({
        player: {
          latestName: p.nameClean,
          latestNameRaw: p.nameRaw,
        },
        profile: null,
        moderation: null,
        slurRules: slurCtx?.rules ?? [],
        slurAllowlist: slurCtx?.allowlist ?? [],
      });
      escapedDisplayName = resolved.escapedDisplayName;
    }

    return {
      steamId: p.steamId,
      teamIndex: p.teamIndex,
      escapedDisplayName,
      score: p.score,
      frags: p.frags,
      deaths: p.deaths,
      damageGiven: p.damageGiven,
      ratingBefore: hist?.displayBefore ?? null,
      ratingAfter: hist?.displayAfter ?? null,
      ratingDelta: hist?.displayDelta ?? null,
      rankSummary,
    };
  });

  // Sort winner first when a winner exists
  if (match.winnerTeam !== null) {
    participants.sort((a, b) => {
      const aWin = a.teamIndex === match.winnerTeam ? 0 : 1;
      const bWin = b.teamIndex === match.winnerTeam ? 0 : 1;
      return aWin - bWin || a.teamIndex - b.teamIndex;
    });
  }

  const demoUrl =
    match.demoR2Key && env.r2PublicBaseUrl
      ? `${env.r2PublicBaseUrl}/${match.demoR2Key.replace(/^\/+/, "")}`
      : null;

  return {
    matchId: match.id,
    region: match.region,
    gametype: match.gametype,
    mapSlug: match.mapName,
    mapDisplayName: match.mapDisplayName ?? match.mapName,
    mapThumbnailUrl: resolveMapThumbnailUrl(
      {
        slug: match.mapName,
        thumbnailR2Key: match.mapThumbnailR2Key ?? null,
      },
      env,
    ),
    serverName: match.serverName ?? "Warfork Ranked Server",
    durationSeconds: match.durationSeconds,
    overtimeSeconds: match.overtimeSeconds,
    forfeit: match.forfeit,
    winnerTeam: match.winnerTeam,
    isRanked: match.isRanked,
    unrankedReason: match.unrankedReason,
    endedAt: match.endedAt,
    matchUrl: `${env.publicSiteUrl}/matches/${match.id}`,
    demoUrl,
    participants,
  };
}

export const DEFAULT_FEED_STALE_PENDING_MS = 30_000;

/**
 * Atomically claims all subscribed Ranked Match Feed channels for `(matchId, region)`
 * using `discord_feed_deliveries` (`delivery_status = 'pending'`), and re-claims any
 * stale `'pending'` rows older than `stalePendingMs` so transient Discord failures or
 * crashes retry cleanly without double-posting.
 */
export async function claimFeedChannelsForMatch(
  db: Database,
  matchId: number,
  region: string,
  options: { now?: Date; stalePendingMs?: number } = {},
): Promise<string[]> {
  const subscribed = await db
    .select({ channelId: discordChannelConfigs.channelId })
    .from(discordChannelConfigs)
    .where(
      and(
        inArray(discordChannelConfigs.mode, ["feed", "both"]),
        sql`${region} = ANY(${discordChannelConfigs.feedRegions})`,
      ),
    );

  if (subscribed.length === 0) {
    return [];
  }

  const now = options.now ?? new Date();
  const stalePendingMs =
    options.stalePendingMs ?? DEFAULT_FEED_STALE_PENDING_MS;
  const staleCutoff = new Date(now.getTime() - stalePendingMs);
  const subscribedIds = subscribed.map((ch) => ch.channelId);

  const inserted = await db
    .insert(discordFeedDeliveries)
    .values(
      subscribedIds.map((channelId) => ({
        channelId,
        matchId,
        deliveredAt: now,
        deliveryStatus: "pending",
        updatedAt: now,
      })),
    )
    .onConflictDoNothing()
    .returning({ channelId: discordFeedDeliveries.channelId });

  const reclaimed = await db
    .update(discordFeedDeliveries)
    .set({
      updatedAt: now,
    })
    .where(
      and(
        eq(discordFeedDeliveries.matchId, matchId),
        inArray(discordFeedDeliveries.channelId, subscribedIds),
        eq(discordFeedDeliveries.deliveryStatus, "pending"),
        lte(discordFeedDeliveries.updatedAt, staleCutoff),
      ),
    )
    .returning({ channelId: discordFeedDeliveries.channelId });

  return Array.from(
    new Set([
      ...inserted.map((r) => r.channelId),
      ...reclaimed.map((r) => r.channelId),
    ]),
  );
}

export async function markFeedChannelDelivered(
  db: Database,
  channelId: string,
  matchId: number,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(discordFeedDeliveries)
    .set({
      deliveryStatus: "delivered",
      deliveredAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(discordFeedDeliveries.channelId, channelId),
        eq(discordFeedDeliveries.matchId, matchId),
      ),
    );
}

/**
 * Fallback sweep query finding recent non-hidden Duel matches (default last 10m)
 * that still need pickup correlation (matching both SteamIDs in SQL), pending
 * pickup result delivery, or Ranked Match Feed delivery/retry.
 */
export async function findRecentUnprocessedMatchIds(
  db: Database,
  options: { windowMinutes?: number; limit?: number; now?: Date } = {},
): Promise<number[]> {
  const now = options.now ?? new Date();
  const windowMinutes = options.windowMinutes ?? 10;
  const limit = options.limit ?? 50;
  const cutoff = new Date(now.getTime() - windowMinutes * 60_000);
  const staleFeedCutoff = new Date(
    now.getTime() - DEFAULT_FEED_STALE_PENDING_MS,
  );

  const rows = await db
    .select({ id: matches.id })
    .from(matches)
    .where(
      and(
        eq(matches.gametype, "duel"),
        eq(matches.isHidden, false),
        gte(matches.ingestedAt, cutoff),
        sql`(${matches.unrankedReason} IS DISTINCT FROM 'bot_present')`,
        sql`(
          (
            NOT EXISTS (SELECT 1 FROM pickup_matches pm_done WHERE pm_done.match_id = ${matches.id})
            AND EXISTS (
              SELECT 1 FROM pickup_matches pm_act
              WHERE pm_act.status = 'active'
                AND pm_act.gametype = 'duel'
                AND pm_act.region = ${matches.region}
                AND pm_act.match_id IS NULL
                AND pm_act.started_at <= ${matches.endedAt}
                AND pm_act.started_at <= (${matches.startedAt} + INTERVAL '60 seconds')
                AND (
                  SELECT COUNT(DISTINCT pmp.steam_id)
                  FROM pickup_match_players pmp
                  INNER JOIN match_participants mp
                    ON mp.match_id = ${matches.id}
                    AND mp.is_bot = false
                    AND mp.steam_id = pmp.steam_id
                  WHERE pmp.pickup_match_id = pm_act.id
                ) = 2
            )
          )
          OR EXISTS (
            SELECT 1 FROM pickup_matches pm_pend
            WHERE pm_pend.match_id = ${matches.id}
              AND pm_pend.status = 'completed'
              AND pm_pend.result_delivered_at IS NULL
          )
          OR EXISTS (
            SELECT 1 FROM discord_channel_configs dcc
            WHERE dcc.mode IN ('feed', 'both')
              AND ${matches.region} = ANY(dcc.feed_regions)
              AND (
                NOT EXISTS (
                  SELECT 1 FROM discord_feed_deliveries dfd
                  WHERE dfd.channel_id = dcc.channel_id
                    AND dfd.match_id = ${matches.id}
                )
                OR EXISTS (
                  SELECT 1 FROM discord_feed_deliveries dfd
                  WHERE dfd.channel_id = dcc.channel_id
                    AND dfd.match_id = ${matches.id}
                    AND dfd.delivery_status = 'pending'
                    AND dfd.updated_at <= ${staleFeedCutoff}
                )
              )
          )
        )`,
      ),
    )
    .orderBy(desc(matches.endedAt), desc(matches.id))
    .limit(limit);

  return rows.map((r) => r.id);
}
