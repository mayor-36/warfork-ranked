import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  isValidSteamId64,
  playerAccountMergeSchema,
} from "@warfork-ranked/shared";
import {
  clipExports,
  clipRenderJobs,
  clips,
  competitions,
  cupCeremonialDmResults,
  cupMatches,
  cupMatchGames,
  cupMatchVetoes,
  cupRegistrations,
  cupSettings,
  cupVods,
  matches,
  matchParticipants,
  playerAccountLinks,
  playerAchievements,
  playerAliases,
  playerRatings,
  players,
  playerXp,
  ratingHistory,
  steamPlayerSummaries,
  xpEvents,
  type Database,
} from "@warfork-ranked/db";
import { recalculateRatingsTx } from "../cli/recalculate.js";
import { invalidateRatingsSnapshotCache } from "../http/snapshotCache.js";
import {
  DEFAULT_SEASON_ID,
  RATING_REPLAY_ADVISORY_LOCK_KEY,
  type DbTransaction,
} from "../ingest/applyDuelRating.js";
import { defaultLogger, type Logger } from "../logger.js";

const MAX_CANONICAL_HOPS = 5;
const ACTIVE_CUP_REG_STATUSES = new Set(["registered", "waitlisted", "checked_in"]);
const INACTIVE_CUP_REG_STATUSES = new Set(["withdrawn", "no_show"]);

export interface MergePlayerAccountsParams {
  primarySteamId: string;
  altSteamId: string;
  reason?: string | null;
  requestedBySteamId: string;
  logger?: Logger;
}

export interface MergePlayerAccountsResult {
  primarySteamId: string;
  altSteamId: string;
  altLastName: string | null;
  matchesMoved: number;
  aliasesMerged: number;
  clipsMoved: number;
  cupRegistrationsMoved: number;
  cupRegistrationsDeduplicated: number;
  cupMatchesUpdated: number;
  matchesReplayed: number;
  overallPlayersRated: number;
}

/**
 * Resolves any linked alt SteamID64s to their canonical primary SteamID64.
 * Returns a map containing only entries that resolve to a different SteamID64.
 */
export async function resolveCanonicalSteamIds(
  dbOrTx: Pick<Database, "select"> | Pick<DbTransaction, "select">,
  steamIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const uniqueIds = [
    ...new Set(
      steamIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => isValidSteamId64(id)),
    ),
  ];

  const resolved = new Map<string, string>();
  if (uniqueIds.length === 0) {
    return resolved;
  }

  let frontier = uniqueIds;
  const directLinks = new Map<string, string>();

  for (let hop = 0; hop < MAX_CANONICAL_HOPS && frontier.length > 0; hop++) {
    const query = dbOrTx
      .select({
        altSteamId: playerAccountLinks.altSteamId,
        primarySteamId: playerAccountLinks.primarySteamId,
      })
      .from(playerAccountLinks)
      .where(inArray(playerAccountLinks.altSteamId, frontier));
    const rows = await (typeof (query as { limit?: unknown }).limit === "function"
      ? query.limit(frontier.length)
      : query);

    if (!Array.isArray(rows) || rows.length === 0) {
      break;
    }

    const nextFrontier = new Set<string>();
    for (const row of rows) {
      if (
        !row ||
        typeof row.altSteamId !== "string" ||
        typeof row.primarySteamId !== "string"
      ) {
        continue;
      }
      directLinks.set(row.altSteamId, row.primarySteamId);
      if (!directLinks.has(row.primarySteamId)) {
        nextFrontier.add(row.primarySteamId);
      }
    }
    frontier = [...nextFrontier];
  }

  for (const rawId of uniqueIds) {
    let curr = rawId;
    const visited = new Set<string>([curr]);
    for (let hop = 0; hop < MAX_CANONICAL_HOPS; hop++) {
      const next = directLinks.get(curr);
      if (!next || visited.has(next)) {
        break;
      }
      visited.add(next);
      curr = next;
    }
    if (curr !== rawId) {
      resolved.set(rawId, curr);
    }
  }

  return resolved;
}

/**
 * Atomically merges an alt/smurf SteamID64 into a canonical primary SteamID64
 * inside a single PostgreSQL transaction under `RATING_REPLAY_ADVISORY_LOCK_KEY`:
 * - Creates a permanent `player_account_links` entry (`altSteamId -> primarySteamId`)
 * - Merges `players` timestamps/fallbacks and `player_aliases`
 * - Reassigns `match_participants`, clips, and all competition/cup records
 * - Deletes the alt's `players` row and derived rows
 * - Replays all ratings, achievements, and XP deterministically
 *
 * Note: `discord_links`, `player_profiles`, `player_bans`, `player_sessions`, and
 * `competition_admins` are intentionally handled by `warfork_admin` on `/admin/moderation`
 * to preserve least-privilege DB role boundaries.
 */
export async function mergePlayerAccounts(
  db: Database,
  rawParams: MergePlayerAccountsParams,
): Promise<MergePlayerAccountsResult> {
  const logger = rawParams.logger ?? defaultLogger;
  const validated = playerAccountMergeSchema.parse({
    primarySteamId: rawParams.primarySteamId,
    altSteamId: rawParams.altSteamId,
    reason: rawParams.reason ?? null,
    banAlt: false,
  });

  const { primarySteamId, altSteamId, reason } = validated;
  const requestedBySteamId = rawParams.requestedBySteamId.trim();
  if (!isValidSteamId64(requestedBySteamId)) {
    throw new Error(`Invalid requestedBySteamId "${requestedBySteamId}".`);
  }

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '120000'`);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${RATING_REPLAY_ADVISORY_LOCK_KEY})`,
    );

    const now = new Date();

    // 1. Validate link state (prevent cycles / conflicting links)
    const existingLinks = await tx
      .select({
        altSteamId: playerAccountLinks.altSteamId,
        primarySteamId: playerAccountLinks.primarySteamId,
      })
      .from(playerAccountLinks)
      .where(
        inArray(playerAccountLinks.altSteamId, [primarySteamId, altSteamId]),
      );

    for (const link of existingLinks) {
      if (link.altSteamId === primarySteamId) {
        throw new Error(
          `Primary SteamID ${primarySteamId} is already merged into ${link.primarySteamId}. Merge into ${link.primarySteamId} instead.`,
        );
      }
      if (
        link.altSteamId === altSteamId &&
        link.primarySteamId !== primarySteamId
      ) {
        throw new Error(
          `Alt SteamID ${altSteamId} is already merged into ${link.primarySteamId}. Unlink it first if you need to re-target.`,
        );
      }
    }

    // 2. Conflict checks: same non-hidden match or direct cup opponent
    const conflictingMatches = await tx
      .select({ matchId: matchParticipants.matchId })
      .from(matchParticipants)
      .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
      .where(
        and(
          eq(matches.isHidden, false),
          inArray(matchParticipants.steamId, [primarySteamId, altSteamId]),
        ),
      )
      .groupBy(matchParticipants.matchId)
      .having(sql`count(DISTINCT ${matchParticipants.steamId}) > 1`);

    if (conflictingMatches.length > 0) {
      const ids = conflictingMatches
        .slice(0, 10)
        .map((r) => `#${r.matchId}`)
        .join(", ");
      throw new Error(
        `Cannot merge: both accounts participated in non-hidden match(es) ${ids}. Hide or void conflicting match(es) first.`,
      );
    }

    const conflictingCupMatches = await tx
      .select({
        id: cupMatches.id,
        matchKey: cupMatches.matchKey,
      })
      .from(cupMatches)
      .where(
        or(
          and(
            eq(cupMatches.player1SteamId, primarySteamId),
            eq(cupMatches.player2SteamId, altSteamId),
          ),
          and(
            eq(cupMatches.player1SteamId, altSteamId),
            eq(cupMatches.player2SteamId, primarySteamId),
          ),
        ),
      );

    if (conflictingCupMatches.length > 0) {
      const keys = conflictingCupMatches
        .slice(0, 10)
        .map((r) => `${r.matchKey} (#${r.id})`)
        .join(", ");
      throw new Error(
        `Cannot merge: both accounts are direct opponents in cup match(es) ${keys}. Resolve the bracket conflict first.`,
      );
    }

    // 3. Ensure & merge primary `players` row
    const [playerRows, summaryRows] = await Promise.all([
      tx
        .select()
        .from(players)
        .where(inArray(players.steamId, [primarySteamId, altSteamId])),
      tx
        .select()
        .from(steamPlayerSummaries)
        .where(eq(steamPlayerSummaries.steamId, primarySteamId))
        .limit(1),
    ]);

    const primaryPlayer =
      playerRows.find((p) => p.steamId === primarySteamId) ?? null;
    const altPlayer = playerRows.find((p) => p.steamId === altSteamId) ?? null;
    const primarySummary = summaryRows[0] ?? null;
    const altLastName = altPlayer?.latestName ?? null;

    if (primaryPlayer && altPlayer) {
      const firstSeenAt =
        primaryPlayer.firstSeenAt.getTime() <= altPlayer.firstSeenAt.getTime()
          ? primaryPlayer.firstSeenAt
          : altPlayer.firstSeenAt;
      const lastSeenAt =
        primaryPlayer.lastSeenAt.getTime() >= altPlayer.lastSeenAt.getTime()
          ? primaryPlayer.lastSeenAt
          : altPlayer.lastSeenAt;

      await tx
        .update(players)
        .set({
          firstSeenAt,
          lastSeenAt,
          countryCode: primaryPlayer.countryCode ?? altPlayer.countryCode,
          steamAvatarHash:
            primaryPlayer.steamAvatarHash ?? altPlayer.steamAvatarHash,
          featuredAchievementId:
            primaryPlayer.featuredAchievementId ??
            altPlayer.featuredAchievementId,
        })
        .where(eq(players.steamId, primarySteamId));
    } else if (!primaryPlayer && altPlayer) {
      const fallbackName =
        primarySummary?.personaName?.trim() || altPlayer.latestName;
      await tx.insert(players).values({
        steamId: primarySteamId,
        latestName: fallbackName,
        latestNameRaw: primarySummary?.personaName?.trim() || altPlayer.latestNameRaw,
        countryCode: primarySummary?.countryCode ?? altPlayer.countryCode,
        steamAvatarHash:
          primarySummary?.steamAvatarHash ?? altPlayer.steamAvatarHash,
        featuredAchievementId: altPlayer.featuredAchievementId,
        firstSeenAt: altPlayer.firstSeenAt,
        lastSeenAt: altPlayer.lastSeenAt,
      });
    } else if (!primaryPlayer && !altPlayer) {
      const fallbackName =
        primarySummary?.personaName?.trim() || primarySteamId;
      await tx.insert(players).values({
        steamId: primarySteamId,
        latestName: fallbackName,
        latestNameRaw: fallbackName,
        countryCode: primarySummary?.countryCode ?? null,
        steamAvatarHash: primarySummary?.steamAvatarHash ?? null,
        firstSeenAt: now,
        lastSeenAt: now,
      });
    }

    // 4. Flatten any transitive links pointing to altSteamId and record the link
    await tx
      .update(playerAccountLinks)
      .set({ primarySteamId })
      .where(eq(playerAccountLinks.primarySteamId, altSteamId));

    await tx
      .insert(playerAccountLinks)
      .values({
        altSteamId,
        primarySteamId,
        altLastName,
        reason,
        linkedBySteamId: requestedBySteamId,
        linkedAt: now,
      })
      .onConflictDoUpdate({
        target: playerAccountLinks.altSteamId,
        set: {
          primarySteamId,
          altLastName: sql`COALESCE(${playerAccountLinks.altLastName}, excluded.alt_last_name)`,
          reason,
          linkedBySteamId: requestedBySteamId,
          linkedAt: now,
        },
      });

    // 5. Merge player_aliases
    const altAliasRows = await tx
      .select({
        name: playerAliases.name,
        nameRaw: playerAliases.nameRaw,
        firstUsedAt: playerAliases.firstUsedAt,
        lastUsedAt: playerAliases.lastUsedAt,
      })
      .from(playerAliases)
      .where(eq(playerAliases.steamId, altSteamId));

    const aliasesToMerge = [...altAliasRows];
    if (
      altPlayer &&
      !aliasesToMerge.some((a) => a.nameRaw === altPlayer.latestNameRaw)
    ) {
      aliasesToMerge.push({
        name: altPlayer.latestName,
        nameRaw: altPlayer.latestNameRaw,
        firstUsedAt: altPlayer.firstSeenAt,
        lastUsedAt: altPlayer.lastSeenAt,
      });
    }

    for (const alias of aliasesToMerge) {
      await tx
        .insert(playerAliases)
        .values({
          steamId: primarySteamId,
          name: alias.name,
          nameRaw: alias.nameRaw,
          firstUsedAt: alias.firstUsedAt,
          lastUsedAt: alias.lastUsedAt,
        })
        .onConflictDoUpdate({
          target: [playerAliases.steamId, playerAliases.nameRaw],
          set: {
            name: alias.name,
            firstUsedAt: sql`LEAST(${playerAliases.firstUsedAt}, excluded.first_used_at)`,
            lastUsedAt: sql`GREATEST(${playerAliases.lastUsedAt}, excluded.last_used_at)`,
          },
        });
    }

    await tx
      .delete(playerAliases)
      .where(eq(playerAliases.steamId, altSteamId));

    // 6. Reassign match_participants
    const movedParticipants = await tx
      .update(matchParticipants)
      .set({ steamId: primarySteamId })
      .where(eq(matchParticipants.steamId, altSteamId))
      .returning({ id: matchParticipants.id });
    const matchesMoved = movedParticipants.length;

    // 7. Reassign clips, clip exports, and clip render jobs
    const [movedCreatorClips, movedPovClips] = await Promise.all([
      tx
        .update(clips)
        .set({ creatorSteamId: primarySteamId, updatedAt: now })
        .where(eq(clips.creatorSteamId, altSteamId))
        .returning({ id: clips.id }),
      tx
        .update(clips)
        .set({ povSteamId: primarySteamId, updatedAt: now })
        .where(eq(clips.povSteamId, altSteamId))
        .returning({ id: clips.id }),
      tx
        .update(clipExports)
        .set({ requestedBySteamId: primarySteamId })
        .where(eq(clipExports.requestedBySteamId, altSteamId)),
      tx
        .update(clipRenderJobs)
        .set({ requestedBySteamId: primarySteamId })
        .where(eq(clipRenderJobs.requestedBySteamId, altSteamId)),
    ]);
    const clipsMoved = new Set([
      ...movedCreatorClips.map((c) => c.id),
      ...movedPovClips.map((c) => c.id),
    ]).size;

    // 8. Reassign competition & cup records
    const altRegRows = await tx
      .select({
        id: cupRegistrations.id,
        competitionId: cupRegistrations.competitionId,
        status: cupRegistrations.status,
        wasWaitlisted: cupRegistrations.wasWaitlisted,
        registeredAt: cupRegistrations.registeredAt,
        checkedInAt: cupRegistrations.checkedInAt,
        bracketGeneratedAt: cupSettings.bracketGeneratedAt,
      })
      .from(cupRegistrations)
      .leftJoin(
        cupSettings,
        eq(cupRegistrations.competitionId, cupSettings.competitionId),
      )
      .where(eq(cupRegistrations.steamId, altSteamId));

    let cupRegistrationsMoved = 0;
    let cupRegistrationsDeduplicated = 0;

    for (const altReg of altRegRows) {
      const primaryRegRows = await tx
        .select({
          id: cupRegistrations.id,
          status: cupRegistrations.status,
        })
        .from(cupRegistrations)
        .where(
          and(
            eq(cupRegistrations.competitionId, altReg.competitionId),
            eq(cupRegistrations.steamId, primarySteamId),
          ),
        )
        .limit(1);

      const primaryReg = primaryRegRows[0] ?? null;
      const bracketUnlocked = altReg.bracketGeneratedAt === null;

      if (!primaryReg) {
        await tx
          .update(cupRegistrations)
          .set({
            steamId: primarySteamId,
            ...(bracketUnlocked
              ? {
                  seed: null,
                  seedOrdinalSnapshot: null,
                  seedRatingSnapshot: null,
                  seedRegionSnapshot: null,
                }
              : {}),
            updatedAt: now,
          })
          .where(eq(cupRegistrations.id, altReg.id));
        cupRegistrationsMoved += 1;
      } else {
        if (
          INACTIVE_CUP_REG_STATUSES.has(primaryReg.status) &&
          ACTIVE_CUP_REG_STATUSES.has(altReg.status)
        ) {
          await tx
            .update(cupRegistrations)
            .set({
              status: altReg.status,
              wasWaitlisted: altReg.wasWaitlisted,
              registeredAt: altReg.registeredAt,
              checkedInAt: altReg.checkedInAt,
              ...(bracketUnlocked
                ? {
                    seed: null,
                    seedOrdinalSnapshot: null,
                    seedRatingSnapshot: null,
                    seedRegionSnapshot: null,
                  }
                : {}),
              updatedAt: now,
            })
            .where(eq(cupRegistrations.id, primaryReg.id));
        }
        await tx
          .delete(cupRegistrations)
          .where(eq(cupRegistrations.id, altReg.id));
        cupRegistrationsDeduplicated += 1;
      }
    }

    const [cm1, cm2, cmW, cmL] = await Promise.all([
      tx
        .update(cupMatches)
        .set({ player1SteamId: primarySteamId, updatedAt: now })
        .where(eq(cupMatches.player1SteamId, altSteamId))
        .returning({ id: cupMatches.id }),
      tx
        .update(cupMatches)
        .set({ player2SteamId: primarySteamId, updatedAt: now })
        .where(eq(cupMatches.player2SteamId, altSteamId))
        .returning({ id: cupMatches.id }),
      tx
        .update(cupMatches)
        .set({ winnerSteamId: primarySteamId, updatedAt: now })
        .where(eq(cupMatches.winnerSteamId, altSteamId))
        .returning({ id: cupMatches.id }),
      tx
        .update(cupMatches)
        .set({ loserSteamId: primarySteamId, updatedAt: now })
        .where(eq(cupMatches.loserSteamId, altSteamId))
        .returning({ id: cupMatches.id }),
    ]);
    const cupMatchesUpdated = new Set([
      ...cm1.map((r) => r.id),
      ...cm2.map((r) => r.id),
      ...cmW.map((r) => r.id),
      ...cmL.map((r) => r.id),
    ]).size;

    await Promise.all([
      tx
        .update(cupMatchGames)
        .set({ winnerSteamId: primarySteamId })
        .where(eq(cupMatchGames.winnerSteamId, altSteamId)),
      tx
        .update(cupMatchGames)
        .set({ recordedBySteamId: primarySteamId })
        .where(eq(cupMatchGames.recordedBySteamId, altSteamId)),
      tx
        .update(cupVods)
        .set({ povSteamId: primarySteamId })
        .where(eq(cupVods.povSteamId, altSteamId)),
      tx
        .update(cupVods)
        .set({ requestedBySteamId: primarySteamId })
        .where(eq(cupVods.requestedBySteamId, altSteamId)),
      tx
        .update(competitions)
        .set({ winnerSteamId: primarySteamId, updatedAt: now })
        .where(eq(competitions.winnerSteamId, altSteamId)),
      tx
        .update(competitions)
        .set({ runnerUpSteamId: primarySteamId, updatedAt: now })
        .where(eq(competitions.runnerUpSteamId, altSteamId)),
      tx
        .update(competitions)
        .set({ thirdPlaceSteamId: primarySteamId, updatedAt: now })
        .where(eq(competitions.thirdPlaceSteamId, altSteamId)),
      tx
        .update(competitions)
        .set({ createdBySteamId: primarySteamId, updatedAt: now })
        .where(eq(competitions.createdBySteamId, altSteamId)),
    ]);

    // cup_ceremonial_dm_results (unique per competitionId, steamId)
    const altDmResults = await tx
      .select()
      .from(cupCeremonialDmResults)
      .where(eq(cupCeremonialDmResults.steamId, altSteamId));

    for (const dmRow of altDmResults) {
      const existingPrimaryDm = await tx
        .select()
        .from(cupCeremonialDmResults)
        .where(
          and(
            eq(cupCeremonialDmResults.competitionId, dmRow.competitionId),
            eq(cupCeremonialDmResults.steamId, primarySteamId),
          ),
        )
        .limit(1);

      const primaryDm = existingPrimaryDm[0] ?? null;
      if (!primaryDm) {
        await tx
          .update(cupCeremonialDmResults)
          .set({ steamId: primarySteamId, updatedAt: now })
          .where(eq(cupCeremonialDmResults.id, dmRow.id));
      } else {
        if (dmRow.placement < primaryDm.placement) {
          await tx
            .update(cupCeremonialDmResults)
            .set({
              placement: dmRow.placement,
              score: dmRow.score,
              frags: dmRow.frags,
              deaths: dmRow.deaths,
              suicides: dmRow.suicides,
              damageGiven: dmRow.damageGiven,
              source: dmRow.source,
              updatedAt: now,
            })
            .where(eq(cupCeremonialDmResults.id, primaryDm.id));
        }
        await tx
          .delete(cupCeremonialDmResults)
          .where(eq(cupCeremonialDmResults.id, dmRow.id));
      }
    }

    // cup_match_vetoes (columns + stepsJson actorSteamId)
    const vetoRows = await tx
      .select()
      .from(cupMatchVetoes)
      .where(
        or(
          eq(cupMatchVetoes.coinTossWinnerSteamId, altSteamId),
          eq(cupMatchVetoes.firstActorSteamId, altSteamId),
          eq(cupMatchVetoes.secondActorSteamId, altSteamId),
          sql`${cupMatchVetoes.stepsJson}::text LIKE ${`%${altSteamId}%`}`,
        ),
      );

    for (const veto of vetoRows) {
      const updatedSteps = Array.isArray(veto.stepsJson)
        ? veto.stepsJson.map((step) =>
            step && step.actorSteamId === altSteamId
              ? { ...step, actorSteamId: primarySteamId }
              : step,
          )
        : veto.stepsJson;

      await tx
        .update(cupMatchVetoes)
        .set({
          coinTossWinnerSteamId:
            veto.coinTossWinnerSteamId === altSteamId
              ? primarySteamId
              : veto.coinTossWinnerSteamId,
          firstActorSteamId:
            veto.firstActorSteamId === altSteamId
              ? primarySteamId
              : veto.firstActorSteamId,
          secondActorSteamId:
            veto.secondActorSteamId === altSteamId
              ? primarySteamId
              : veto.secondActorSteamId,
          stepsJson: updatedSteps,
          updatedAt: now,
        })
        .where(eq(cupMatchVetoes.cupMatchId, veto.cupMatchId));
    }

    // 9. Clear alt derived rows & delete alt players row
    await tx.delete(ratingHistory).where(eq(ratingHistory.steamId, altSteamId));
    await tx.delete(playerRatings).where(eq(playerRatings.steamId, altSteamId));
    await tx
      .delete(playerAchievements)
      .where(eq(playerAchievements.steamId, altSteamId));
    await tx.delete(xpEvents).where(eq(xpEvents.steamId, altSteamId));
    await tx.delete(playerXp).where(eq(playerXp.steamId, altSteamId));
    await tx.delete(players).where(eq(players.steamId, altSteamId));

    // 10. Deterministic full recalculation of ratings, achievements, and XP
    const recalcSummary = await recalculateRatingsTx(tx, {
      gametype: "duel",
      seasonId: DEFAULT_SEASON_ID,
    });

    return {
      primarySteamId,
      altSteamId,
      altLastName,
      matchesMoved,
      aliasesMerged: aliasesToMerge.length,
      clipsMoved,
      cupRegistrationsMoved,
      cupRegistrationsDeduplicated,
      cupMatchesUpdated,
      matchesReplayed: recalcSummary.matchesReplayed,
      overallPlayersRated: recalcSummary.overallPlayersRated,
    };
  });

  invalidateRatingsSnapshotCache();
  logger.info("player_accounts_merged", {
    primarySteamId: result.primarySteamId,
    altSteamId: result.altSteamId,
    matchesMoved: result.matchesMoved,
    aliasesMerged: result.aliasesMerged,
    clipsMoved: result.clipsMoved,
    cupRegistrationsMoved: result.cupRegistrationsMoved,
    cupRegistrationsDeduplicated: result.cupRegistrationsDeduplicated,
    cupMatchesUpdated: result.cupMatchesUpdated,
    matchesReplayed: result.matchesReplayed,
  });

  return result;
}
