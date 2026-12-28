import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  COMPETITION_EVENT_NOTIFY_CHANNEL,
  normalizeMapSlug,
} from "@warfork-ranked/shared";
import {
  competitions,
  cupCeremonialDm,
  cupCeremonialDmResults,
  cupRegistrations,
  cupSettings,
  matches,
  matchParticipants,
  type Database,
} from "@warfork-ranked/db";
import { defaultLogger, type Logger } from "../logger.js";

export const CUP_DM_START_GRACE_MS = 2 * 60 * 1000;
export const CUP_DM_MIN_CHECKED_IN_PLAYERS = 2;

export interface DmMatchRecordForCup {
  id: number;
  serverId: number | null;
  gametype: string;
  mapName: string;
  startedAt: Date;
  endedAt: Date;
  isHidden: boolean;
  unrankedReason: string | null;
}

export interface DmParticipantForCup {
  steamId: string | null;
  isBot: boolean;
  score: number;
  frags: number;
  deaths: number;
  suicides: number;
  damageGiven: number;
}

export interface EligibleDmParticipant {
  steamId: string;
  score: number;
  frags: number;
  deaths: number;
  suicides: number;
  damageGiven: number;
}

export interface EligibleDmMatchInput {
  matchId: number;
  serverId: number | null;
  mapName: string;
  startedAt: Date;
  endedAt: Date;
  participants: EligibleDmParticipant[];
}

export interface CupDmCandidateRow {
  competitionId: number;
  competitionStatus: string;
  dmStatus: string;
  dmMapName: string;
  serverId: number | null;
  matchId: number | null;
  serverProvisionedAt: Date | null;
  dmCreatedAt: Date;
  allowAnyMapAutoPull: boolean;
}

export interface RankedDmStanding extends EligibleDmParticipant {
  placement: number;
}

export interface CeremonialDmCompletedNotifyPayload {
  competitionType: "cup";
  eventType: "ceremonial_dm_completed";
  competitionId: number;
}

export type CupDmAttachmentResult =
  | {
      attached: false;
      reason:
        | "match_not_found"
        | "ineligible_match"
        | "already_attached"
        | "no_matching_cup_dm";
    }
  | {
      attached: true;
      competitionId: number;
      matchId: number;
      matchKind: "primary" | "fallback";
      resultsCount: number;
      emittedEvents: CeremonialDmCompletedNotifyPayload[];
    };

export interface MatchIngestedDmToCupsOptions {
  logger?: Logger;
  now?: () => Date;
}

/**
 * Extracts an eligible human FFA DM match representation from a persisted
 * `matches` row and its `match_participants`. Requires `gametype === "dm"`,
 * non-hidden, non-voided, and at least 2 distinct human SteamID64 participants.
 */
export function extractEligibleDmForCup(
  match: DmMatchRecordForCup,
  participants: readonly DmParticipantForCup[],
): EligibleDmMatchInput | null {
  if (match.gametype !== "dm") {
    return null;
  }
  if (match.isHidden) {
    return null;
  }
  if (match.unrankedReason === "admin_voided") {
    return null;
  }

  const normalizedMap = normalizeMapSlug(match.mapName);
  if (!normalizedMap) {
    return null;
  }

  const bySteamId = new Map<string, EligibleDmParticipant>();
  for (const p of participants) {
    if (p.isBot) {
      continue;
    }
    const sid = p.steamId?.trim() ?? "";
    if (!sid) {
      continue;
    }
    const candidate: EligibleDmParticipant = {
      steamId: sid,
      score: p.score,
      frags: p.frags,
      deaths: Math.max(0, p.deaths),
      suicides: Math.max(0, p.suicides),
      damageGiven: Math.max(0, p.damageGiven),
    };
    const prev = bySteamId.get(sid);
    if (!prev || candidate.score > prev.score) {
      bySteamId.set(sid, candidate);
    }
  }

  const humanParticipants = [...bySteamId.values()];
  if (humanParticipants.length < CUP_DM_MIN_CHECKED_IN_PLAYERS) {
    return null;
  }

  return {
    matchId: match.id,
    serverId: match.serverId,
    mapName: normalizedMap,
    startedAt: match.startedAt,
    endedAt: match.endedAt,
    participants: humanParticipants,
  };
}

/**
 * Deterministically ranks participating checked-in DM players by:
 * 1. `score` DESC
 * 2. `damageGiven` DESC
 * 3. `deaths` ASC
 * 4. `steamId` ASC
 */
export function rankDmParticipants(
  participants: readonly EligibleDmParticipant[],
): RankedDmStanding[] {
  const sorted = [...participants].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.damageGiven !== a.damageGiven) return b.damageGiven - a.damageGiven;
    if (a.deaths !== b.deaths) return a.deaths - b.deaths;
    return a.steamId.localeCompare(b.steamId);
  });

  return sorted.map((entry, idx) => ({
    ...entry,
    placement: idx + 1,
  }));
}

/**
 * Evaluates whether a Ceremonial DM candidate matches an ingested DM match:
 * - Primary: `cup_ceremonial_dm.server_id === dm.serverId` AND
 *   `dm.startedAt >= serverProvisionedAt - 2m` AND `>= 2` checked-in registrants.
 * - Fallback: `dm.startedAt >= cup_ceremonial_dm.createdAt - 2m`, map matches
 *   `cup_ceremonial_dm.map_name` (or `allowAnyMapAutoPull = true`), and `>= 2`
 *   checked-in registrants.
 */
export function evaluateCupDmCandidate(
  candidate: CupDmCandidateRow,
  dm: EligibleDmMatchInput,
  checkedInSteamIds: ReadonlySet<string>,
):
  | { eligible: false }
  | {
      eligible: true;
      matchKind: "primary" | "fallback";
      matchedPlayers: EligibleDmParticipant[];
    } {
  if (candidate.competitionStatus !== "ceremonial_dm") {
    return { eligible: false };
  }
  if (
    candidate.dmStatus !== "pending" &&
    candidate.dmStatus !== "provisioned" &&
    candidate.dmStatus !== "in_progress"
  ) {
    return { eligible: false };
  }
  if (candidate.matchId !== null) {
    return { eligible: false };
  }

  const matchedPlayers = dm.participants.filter((p) =>
    checkedInSteamIds.has(p.steamId),
  );
  if (matchedPlayers.length < CUP_DM_MIN_CHECKED_IN_PLAYERS) {
    return { eligible: false };
  }

  // Primary match: provisioned server matches match.serverId within 2m grace
  if (
    candidate.serverId !== null &&
    dm.serverId !== null &&
    candidate.serverId === dm.serverId &&
    candidate.serverProvisionedAt !== null &&
    dm.startedAt.getTime() >=
      candidate.serverProvisionedAt.getTime() - CUP_DM_START_GRACE_MS
  ) {
    return {
      eligible: true,
      matchKind: "primary",
      matchedPlayers,
    };
  }

  // Fallback match: createdAt grace + map match (or allowAnyMapAutoPull)
  if (
    dm.startedAt.getTime() >=
    candidate.dmCreatedAt.getTime() - CUP_DM_START_GRACE_MS
  ) {
    const expectedMap = normalizeMapSlug(candidate.dmMapName);
    if (candidate.allowAnyMapAutoPull || expectedMap === dm.mapName) {
      return {
        eligible: true,
        matchKind: "fallback",
        matchedPlayers,
      };
    }
  }

  return { eligible: false };
}

/**
 * Attempts to auto-attach an ingested unranked DM match (`matches.id`) to an
 * active cup in `status = 'ceremonial_dm'`. Inside a locked transaction
 * (`FOR UPDATE` on `competitions` then `cup_ceremonial_dm`), upserts
 * `cup_ceremonial_dm_results` (`source = 'auto_pulled'`), marks
 * `cup_ceremonial_dm` completed (clearing `server_id`), and emits
 * `pg_notify('warfork_competition_event', ...)` with `ceremonial_dm_completed`.
 */
export async function matchIngestedDmToCups(
  db: Database,
  matchId: number,
  options: MatchIngestedDmToCupsOptions = {},
): Promise<CupDmAttachmentResult> {
  const logger = options.logger ?? defaultLogger;
  const nowFn = options.now ?? (() => new Date());

  const matchRows = await db
    .select({
      id: matches.id,
      serverId: matches.serverId,
      gametype: matches.gametype,
      mapName: matches.mapName,
      startedAt: matches.startedAt,
      endedAt: matches.endedAt,
      isHidden: matches.isHidden,
      unrankedReason: matches.unrankedReason,
    })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);

  const matchRow = matchRows[0];
  if (!matchRow) {
    return { attached: false, reason: "match_not_found" };
  }

  const participantRows = await db
    .select({
      steamId: matchParticipants.steamId,
      isBot: matchParticipants.isBot,
      score: matchParticipants.score,
      frags: matchParticipants.frags,
      deaths: matchParticipants.deaths,
      suicides: matchParticipants.suicides,
      damageGiven: matchParticipants.damageGiven,
    })
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, matchId));

  const dm = extractEligibleDmForCup(matchRow, participantRows);
  if (!dm) {
    return { attached: false, reason: "ineligible_match" };
  }

  const alreadyAttached = await db
    .select({ competitionId: cupCeremonialDm.competitionId })
    .from(cupCeremonialDm)
    .where(eq(cupCeremonialDm.matchId, matchId))
    .limit(1);
  if (alreadyAttached[0]) {
    return { attached: false, reason: "already_attached" };
  }

  const candidates = await db
    .select({
      competitionId: cupCeremonialDm.competitionId,
      competitionStatus: competitions.status,
      dmStatus: cupCeremonialDm.status,
      dmMapName: cupCeremonialDm.mapName,
      serverId: cupCeremonialDm.serverId,
      matchId: cupCeremonialDm.matchId,
      serverProvisionedAt: cupCeremonialDm.serverProvisionedAt,
      dmCreatedAt: cupCeremonialDm.createdAt,
      allowAnyMapAutoPull: cupSettings.allowAnyMapAutoPull,
    })
    .from(cupCeremonialDm)
    .innerJoin(competitions, eq(competitions.id, cupCeremonialDm.competitionId))
    .innerJoin(cupSettings, eq(cupSettings.competitionId, competitions.id))
    .where(
      and(
        eq(competitions.status, "ceremonial_dm"),
        inArray(cupCeremonialDm.status, [
          "pending",
          "provisioned",
          "in_progress",
        ]),
      ),
    )
    .orderBy(asc(cupCeremonialDm.createdAt), asc(cupCeremonialDm.competitionId));

  if (candidates.length === 0) {
    return { attached: false, reason: "no_matching_cup_dm" };
  }

  const evaluated: Array<{
    candidate: CupDmCandidateRow;
    matchKind: "primary" | "fallback";
  }> = [];

  const candidateCompIds = candidates.map((c) => c.competitionId);
  const allRegRows = await db
    .select({
      competitionId: cupRegistrations.competitionId,
      steamId: cupRegistrations.steamId,
    })
    .from(cupRegistrations)
    .where(
      and(
        inArray(cupRegistrations.competitionId, candidateCompIds),
        eq(cupRegistrations.status, "checked_in"),
      ),
    );
  const checkedInByComp = new Map<number, Set<string>>();
  for (const reg of allRegRows) {
    let set = checkedInByComp.get(reg.competitionId);
    if (!set) {
      set = new Set<string>();
      checkedInByComp.set(reg.competitionId, set);
    }
    set.add(reg.steamId);
  }

  for (const candidate of candidates) {
    const checkedInSet =
      checkedInByComp.get(candidate.competitionId) ?? new Set<string>();
    const check = evaluateCupDmCandidate(candidate, dm, checkedInSet);
    if (check.eligible) {
      evaluated.push({ candidate, matchKind: check.matchKind });
    }
  }

  if (evaluated.length === 0) {
    return { attached: false, reason: "no_matching_cup_dm" };
  }

  // Prefer primary server-matched candidates over fallback map-matched ones
  evaluated.sort((a, b) => {
    if (a.matchKind !== b.matchKind) {
      return a.matchKind === "primary" ? -1 : 1;
    }
    return a.candidate.competitionId - b.candidate.competitionId;
  });

  for (const { candidate } of evaluated) {
    const outcome = await db.transaction(async (tx) => {
      const lockedComps = await tx
        .select({
          id: competitions.id,
          status: competitions.status,
        })
        .from(competitions)
        .where(eq(competitions.id, candidate.competitionId))
        .for("update");

      const comp = lockedComps[0];
      if (!comp || comp.status !== "ceremonial_dm") {
        return { kind: "skip" as const };
      }

      const lockedDmRows = await tx
        .select({
          competitionId: cupCeremonialDm.competitionId,
          status: cupCeremonialDm.status,
          mapName: cupCeremonialDm.mapName,
          serverId: cupCeremonialDm.serverId,
          matchId: cupCeremonialDm.matchId,
          serverProvisionedAt: cupCeremonialDm.serverProvisionedAt,
          createdAt: cupCeremonialDm.createdAt,
        })
        .from(cupCeremonialDm)
        .where(eq(cupCeremonialDm.competitionId, comp.id))
        .for("update");

      const dmRow = lockedDmRows[0];
      if (!dmRow) {
        return { kind: "skip" as const };
      }

      const settingsRows = await tx
        .select({
          allowAnyMapAutoPull: cupSettings.allowAnyMapAutoPull,
        })
        .from(cupSettings)
        .where(eq(cupSettings.competitionId, comp.id))
        .limit(1);
      const settings = settingsRows[0];
      if (!settings) {
        return { kind: "skip" as const };
      }

      const regRows = await tx
        .select({ steamId: cupRegistrations.steamId })
        .from(cupRegistrations)
        .where(
          and(
            eq(cupRegistrations.competitionId, comp.id),
            eq(cupRegistrations.status, "checked_in"),
          ),
        );
      const checkedInSet = new Set(regRows.map((r) => r.steamId));

      const recheck = evaluateCupDmCandidate(
        {
          competitionId: comp.id,
          competitionStatus: comp.status,
          dmStatus: dmRow.status,
          dmMapName: dmRow.mapName,
          serverId: dmRow.serverId,
          matchId: dmRow.matchId,
          serverProvisionedAt: dmRow.serverProvisionedAt,
          dmCreatedAt: dmRow.createdAt,
          allowAnyMapAutoPull: settings.allowAnyMapAutoPull,
        },
        dm,
        checkedInSet,
      );
      if (!recheck.eligible) {
        return { kind: "skip" as const };
      }

      const existingAttach = await tx
        .select({ competitionId: cupCeremonialDm.competitionId })
        .from(cupCeremonialDm)
        .where(eq(cupCeremonialDm.matchId, dm.matchId))
        .limit(1);
      if (existingAttach[0]) {
        return { kind: "already_attached" as const };
      }

      const now = nowFn();
      const ranked = rankDmParticipants(recheck.matchedPlayers);

      await tx
        .delete(cupCeremonialDmResults)
        .where(eq(cupCeremonialDmResults.competitionId, comp.id));

      if (ranked.length > 0) {
        await tx.insert(cupCeremonialDmResults).values(
          ranked.map((entry) => ({
            competitionId: comp.id,
            steamId: entry.steamId,
            placement: entry.placement,
            score: entry.score,
            frags: entry.frags,
            deaths: entry.deaths,
            suicides: entry.suicides,
            damageGiven: entry.damageGiven,
            source: "auto_pulled",
            updatedAt: now,
          })),
        );
      }

      try {
        await tx
          .update(cupCeremonialDm)
          .set({
            status: "completed",
            matchId: dm.matchId,
            serverId: null,
            completedAt: dm.endedAt,
            updatedAt: now,
          })
          .where(eq(cupCeremonialDm.competitionId, comp.id));
      } catch (updateErr: unknown) {
        const rec = updateErr as { code?: unknown; cause?: { code?: unknown } };
        if (rec?.code === "23505" || rec?.cause?.code === "23505") {
          return { kind: "already_attached" as const };
        }
        throw updateErr;
      }

      const event: CeremonialDmCompletedNotifyPayload = {
        competitionType: "cup",
        eventType: "ceremonial_dm_completed",
        competitionId: comp.id,
      };
      await tx.execute(
        sql`SELECT pg_notify(${COMPETITION_EVENT_NOTIFY_CHANNEL}, ${JSON.stringify(event)})`,
      );

      return {
        kind: "attached" as const,
        result: {
          attached: true as const,
          competitionId: comp.id,
          matchId: dm.matchId,
          matchKind: recheck.matchKind,
          resultsCount: ranked.length,
          emittedEvents: [event],
        },
      };
    });

    if (outcome.kind === "already_attached") {
      return { attached: false, reason: "already_attached" };
    }
    if (outcome.kind === "attached") {
      logger.info("cup_ceremonial_dm_auto_pulled", {
        matchId: dm.matchId,
        mapName: dm.mapName,
        competitionId: outcome.result.competitionId,
        matchKind: outcome.result.matchKind,
        resultsCount: outcome.result.resultsCount,
      });
      return outcome.result;
    }
  }

  return { attached: false, reason: "no_matching_cup_dm" };
}
