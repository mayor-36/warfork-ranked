import { and, desc, eq, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { matches, matchParticipants, type Database } from "@warfork-ranked/db";
import { getHiddenProfileSteamIds } from "./playerContext.js";

export interface HeadToHeadMatchRow {
  matchId: number;
  region: string;
  mapName: string;
  endedAt: Date;
  durationSeconds: number;
  overtimeSeconds: number;
  forfeit: boolean;
  winnerTeam: number | null;
  teamA: number;
  scoreA: number;
  fragsA: number;
  damageA: number;
  teamB: number;
  scoreB: number;
  fragsB: number;
  damageB: number;
}

export interface HeadToHeadMapBreakdown {
  mapName: string;
  played: number;
  winsA: number;
  winsB: number;
  draws: number;
}

export interface HeadToHeadRecentMeeting {
  matchId: number;
  region: string;
  mapName: string;
  endedAt: Date;
  scoreA: number;
  scoreB: number;
  outcomeForA: "win" | "loss" | "draw";
  forfeit: boolean;
  overtimeSeconds: number;
}

export interface HeadToHeadSummary {
  totalMatches: number;
  winsA: number;
  winsB: number;
  draws: number;
  winRateA: number;
  winRateB: number;
  totalFragsA: number;
  totalFragsB: number;
  totalDamageA: number;
  totalDamageB: number;
  mapBreakdown: HeadToHeadMapBreakdown[];
  recentMeetings: HeadToHeadRecentMeeting[];
}

/**
 * Pure aggregator turning pairwise Duel match rows (ordered newest first) into
 * head-to-head series totals, per-map breakdown (top 6), and last 5 meetings.
 */
export function aggregateHeadToHead(
  rows: readonly HeadToHeadMatchRow[],
): HeadToHeadSummary {
  let winsA = 0;
  let winsB = 0;
  let draws = 0;
  let totalFragsA = 0;
  let totalFragsB = 0;
  let totalDamageA = 0;
  let totalDamageB = 0;

  const byMap = new Map<string, HeadToHeadMapBreakdown>();
  const recentMeetings: HeadToHeadRecentMeeting[] = [];

  for (const row of rows) {
    let outcomeForA: "win" | "loss" | "draw";
    if (row.winnerTeam === row.teamA) {
      winsA++;
      outcomeForA = "win";
    } else if (row.winnerTeam === row.teamB) {
      winsB++;
      outcomeForA = "loss";
    } else {
      draws++;
      outcomeForA = "draw";
    }

    totalFragsA += row.fragsA;
    totalFragsB += row.fragsB;
    totalDamageA += row.damageA;
    totalDamageB += row.damageB;

    const mapKey = row.mapName.toLowerCase();
    let mapEntry = byMap.get(mapKey);
    if (!mapEntry) {
      mapEntry = { mapName: mapKey, played: 0, winsA: 0, winsB: 0, draws: 0 };
      byMap.set(mapKey, mapEntry);
    }
    mapEntry.played++;
    if (outcomeForA === "win") {
      mapEntry.winsA++;
    } else if (outcomeForA === "loss") {
      mapEntry.winsB++;
    } else {
      mapEntry.draws++;
    }

    if (recentMeetings.length < 5) {
      recentMeetings.push({
        matchId: row.matchId,
        region: row.region,
        mapName: mapKey,
        endedAt: row.endedAt,
        scoreA: row.scoreA,
        scoreB: row.scoreB,
        outcomeForA,
        forfeit: row.forfeit,
        overtimeSeconds: row.overtimeSeconds,
      });
    }
  }

  const totalMatches = rows.length;
  const decided = winsA + winsB;
  const winRateA = decided > 0 ? Math.round((winsA / decided) * 100) : 0;
  const winRateB = decided > 0 ? Math.round((winsB / decided) * 100) : 0;

  const mapBreakdown = Array.from(byMap.values())
    .sort((a, b) => b.played - a.played || a.mapName.localeCompare(b.mapName))
    .slice(0, 6);

  return {
    totalMatches,
    winsA,
    winsB,
    draws,
    winRateA,
    winRateB,
    totalFragsA,
    totalFragsB,
    totalDamageA,
    totalDamageB,
    mapBreakdown,
    recentMeetings,
  };
}

/**
 * Direct PostgreSQL head-to-head query for two SteamID64s across non-hidden,
 * non-bot Duel matches (optionally filtered by region).
 */
export async function queryHeadToHead(
  db: Database,
  params: {
    steamIdA: string;
    steamIdB: string;
    region?: string | null;
  },
): Promise<HeadToHeadSummary> {
  const hiddenSet = await getHiddenProfileSteamIds(db, [
    params.steamIdA,
    params.steamIdB,
  ]);
  if (hiddenSet.size > 0) {
    return aggregateHeadToHead([]);
  }

  const mpA = alias(matchParticipants, "mp_a");
  const mpB = alias(matchParticipants, "mp_b");

  const conditions = [
    eq(matches.gametype, "duel"),
    eq(matches.isHidden, false),
    sql`(${matches.unrankedReason} IS DISTINCT FROM 'bot_present')`,
    eq(mpA.steamId, params.steamIdA),
    eq(mpB.steamId, params.steamIdB),
    eq(mpA.isBot, false),
    eq(mpB.isBot, false),
    ne(mpA.teamIndex, mpB.teamIndex),
  ];

  if (params.region) {
    conditions.push(eq(matches.region, params.region));
  }

  const rows = await db
    .select({
      matchId: matches.id,
      region: matches.region,
      mapName: matches.mapName,
      endedAt: matches.endedAt,
      durationSeconds: matches.durationSeconds,
      overtimeSeconds: matches.overtimeSeconds,
      forfeit: matches.forfeit,
      winnerTeam: matches.winnerTeam,
      teamA: mpA.teamIndex,
      scoreA: mpA.score,
      fragsA: mpA.frags,
      damageA: mpA.damageGiven,
      teamB: mpB.teamIndex,
      scoreB: mpB.score,
      fragsB: mpB.frags,
      damageB: mpB.damageGiven,
    })
    .from(matches)
    .innerJoin(mpA, eq(mpA.matchId, matches.id))
    .innerJoin(mpB, eq(mpB.matchId, matches.id))
    .where(and(...conditions))
    .orderBy(desc(matches.endedAt), desc(matches.id));

  return aggregateHeadToHead(rows);
}
