import { toOrdinal } from "../rating/openskill.js";
import { isValidRegion, type RegionSlug } from "../warfork/regions.js";

export interface CupRegistrationForPromotion {
  steamId: string;
  status: string;
  wasWaitlisted: boolean;
  registeredAt: Date | string;
}

export interface WaitlistPromotionResult<T extends CupRegistrationForPromotion> {
  promoted: T[];
  overflowWaitlisted: T[];
  notCheckedIn: T[];
}

function toTimestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function compareByRegistrationOrder<T extends CupRegistrationForPromotion>(
  a: T,
  b: T,
): number {
  const timeDiff = toTimestampMs(a.registeredAt) - toTimestampMs(b.registeredAt);
  if (timeDiff !== 0 && Number.isFinite(timeDiff)) {
    return timeDiff;
  }
  return a.steamId.localeCompare(b.steamId);
}

/**
 * Selects up to `maxPlayers` checked-in registrations for bracket generation:
 * main-spot registrants (`wasWaitlisted = false`, oldest first) take priority,
 * followed by waitlisted registrants (`wasWaitlisted = true`, oldest first).
 */
export function promoteWaitlistForBracket<T extends CupRegistrationForPromotion>(
  registrations: readonly T[],
  maxPlayers: number,
): WaitlistPromotionResult<T> {
  const cap = Math.max(0, Math.floor(maxPlayers));
  const mainCheckedIn: T[] = [];
  const waitlistCheckedIn: T[] = [];
  const notCheckedIn: T[] = [];

  for (const reg of registrations) {
    if (reg.status !== "checked_in") {
      notCheckedIn.push(reg);
      continue;
    }
    if (reg.wasWaitlisted) {
      waitlistCheckedIn.push(reg);
    } else {
      mainCheckedIn.push(reg);
    }
  }

  mainCheckedIn.sort(compareByRegistrationOrder);
  waitlistCheckedIn.sort(compareByRegistrationOrder);

  const ordered = [...mainCheckedIn, ...waitlistCheckedIn];
  return {
    promoted: ordered.slice(0, cap),
    overflowWaitlisted: ordered.slice(cap),
    notCheckedIn,
  };
}

export interface CupRatingSnapshotRow {
  steamId: string;
  region: string;
  mu: number;
  sigma: number;
  ordinal?: number | null;
  displayRating: number;
  matchesPlayed: number;
  gametype?: string;
  seasonId?: string;
  mapName?: string;
}

export interface SeededCupParticipant {
  steamId: string;
  seed: number;
  seedOrdinalSnapshot: number | null;
  seedRatingSnapshot: number | null;
  seedRegionSnapshot: RegionSlug | null;
  matchesPlayedSnapshot: number;
}

export interface CeremonialDmResultRow {
  steamId: string;
  score: number;
  damageGiven: number;
  deaths: number;
  frags?: number;
  suicides?: number;
  placement?: number;
}

interface BestRatingSnapshot {
  ordinal: number;
  displayRating: number;
  matchesPlayed: number;
  region: RegionSlug;
}

function resolveBestRatingSnapshot(
  steamId: string,
  ratingsBySteam: ReadonlyMap<string, readonly CupRatingSnapshotRow[]>,
  regionSet: ReadonlySet<string>,
): BestRatingSnapshot | null {
  const rows = ratingsBySteam.get(steamId) ?? [];
  let bestRow: BestRatingSnapshot | null = null;

  for (const row of rows) {
    if (row.steamId !== steamId) {
      continue;
    }
    if (!regionSet.has(row.region) || !isValidRegion(row.region)) {
      continue;
    }
    if (row.gametype !== undefined && row.gametype !== "duel") {
      continue;
    }
    if (row.seasonId !== undefined && row.seasonId !== "all-time") {
      continue;
    }
    if (row.mapName !== undefined && row.mapName !== "all") {
      continue;
    }
    if (row.matchesPlayed <= 0) {
      continue;
    }

    const ord =
      typeof row.ordinal === "number" && Number.isFinite(row.ordinal)
        ? row.ordinal
        : toOrdinal(row.mu, row.sigma);

    if (
      bestRow === null ||
      ord > bestRow.ordinal ||
      (ord === bestRow.ordinal &&
        row.displayRating > bestRow.displayRating) ||
      (ord === bestRow.ordinal &&
        row.displayRating === bestRow.displayRating &&
        row.matchesPlayed > bestRow.matchesPlayed) ||
      (ord === bestRow.ordinal &&
        row.displayRating === bestRow.displayRating &&
        row.matchesPlayed === bestRow.matchesPlayed &&
        row.region.localeCompare(bestRow.region) < 0)
    ) {
      bestRow = {
        ordinal: ord,
        displayRating: row.displayRating,
        matchesPlayed: row.matchesPlayed,
        region: row.region,
      };
    }
  }

  return bestRow;
}

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const idx = Math.min(i, Math.max(0, j));
    const tmp = items[i]!;
    items[i] = items[idx]!;
    items[idx] = tmp;
  }
}

/**
 * Computes automated 1..N seeds using each participant's highest OpenSkill
 * conservative ordinal (`mu - 3*sigma`) across the competition's selected regions.
 *
 * Rated players sort by:
 *   1. `bestOrdinal` descending
 *   2. `displayRating` descending
 *   3. `matchesPlayed` descending
 *   4. deterministic seeded shuffle via `rng`
 * Unrated players (0 matches in `selectedRegions`) are shuffled at the bottom.
 */
export function computeAutoSeeds(
  participants: readonly { steamId: string }[],
  ratingsBySteam: ReadonlyMap<string, readonly CupRatingSnapshotRow[]>,
  selectedRegions: readonly RegionSlug[],
  rng: () => number = Math.random,
): SeededCupParticipant[] {
  const regionSet = new Set<string>(selectedRegions);
  const seenSteamIds = new Set<string>();

  interface RatedEntry {
    steamId: string;
    bestOrdinal: number;
    displayRating: number;
    matchesPlayed: number;
    region: RegionSlug;
    tieBreak: number;
  }

  const rated: RatedEntry[] = [];
  const unrated: string[] = [];

  for (const participant of participants) {
    if (seenSteamIds.has(participant.steamId)) {
      continue;
    }
    seenSteamIds.add(participant.steamId);

    const bestRow = resolveBestRatingSnapshot(
      participant.steamId,
      ratingsBySteam,
      regionSet,
    );

    if (bestRow !== null) {
      rated.push({
        steamId: participant.steamId,
        bestOrdinal: bestRow.ordinal,
        displayRating: bestRow.displayRating,
        matchesPlayed: bestRow.matchesPlayed,
        region: bestRow.region,
        tieBreak: 0,
      });
    } else {
      unrated.push(participant.steamId);
    }
  }

  for (const entry of rated) {
    entry.tieBreak = rng();
  }

  rated.sort((a, b) => {
    if (b.bestOrdinal !== a.bestOrdinal) {
      return b.bestOrdinal - a.bestOrdinal;
    }
    if (b.displayRating !== a.displayRating) {
      return b.displayRating - a.displayRating;
    }
    if (b.matchesPlayed !== a.matchesPlayed) {
      return b.matchesPlayed - a.matchesPlayed;
    }
    if (a.tieBreak !== b.tieBreak) {
      return a.tieBreak - b.tieBreak;
    }
    return a.steamId.localeCompare(b.steamId);
  });

  shuffleInPlace(unrated, rng);

  const result: SeededCupParticipant[] = [];
  for (const entry of rated) {
    result.push({
      steamId: entry.steamId,
      seed: result.length + 1,
      seedOrdinalSnapshot: entry.bestOrdinal,
      seedRatingSnapshot: entry.displayRating,
      seedRegionSnapshot: entry.region,
      matchesPlayedSnapshot: entry.matchesPlayed,
    });
  }
  for (const steamId of unrated) {
    result.push({
      steamId,
      seed: result.length + 1,
      seedOrdinalSnapshot: null,
      seedRatingSnapshot: null,
      seedRegionSnapshot: null,
      matchesPlayedSnapshot: 0,
    });
  }

  return result;
}

/**
 * Computes 1..N bracket seeds from Ceremonial DM standings with OpenSkill fallback
 * for checked-in players who did not participate in the DM match.
 *
 * 1. DM finishers (present in `dmResults`) sort by:
 *    - `score` DESC
 *    - `damageGiven` DESC
 *    - `deaths` ASC
 *    - Highest OpenSkill `ordinal` in `selectedRegions` DESC (rated ahead of unrated)
 *    - `displayRating` DESC
 *    - Deterministic `rng()` tie-break -> `steamId` lexicographical
 * 2. DM no-shows (absent from `dmResults`) are appended strictly below all DM
 *    finishers, ordered via `computeAutoSeeds(...)`.
 */
export function computeCeremonialDmSeeds(
  participants: readonly { steamId: string }[],
  dmResults: readonly CeremonialDmResultRow[],
  ratingsBySteam: ReadonlyMap<string, readonly CupRatingSnapshotRow[]>,
  selectedRegions: readonly RegionSlug[],
  rng: () => number = Math.random,
): SeededCupParticipant[] {
  const regionSet = new Set<string>(selectedRegions);
  const dmBySteam = new Map<string, CeremonialDmResultRow>();
  for (const row of dmResults) {
    if (!dmBySteam.has(row.steamId)) {
      dmBySteam.set(row.steamId, row);
    }
  }

  interface DmFinisherEntry {
    steamId: string;
    dm: CeremonialDmResultRow;
    rating: BestRatingSnapshot | null;
    tieBreak: number;
  }

  const finishers: DmFinisherEntry[] = [];
  const noShows: { steamId: string }[] = [];
  const seenSteamIds = new Set<string>();

  for (const participant of participants) {
    if (seenSteamIds.has(participant.steamId)) {
      continue;
    }
    seenSteamIds.add(participant.steamId);

    const dm = dmBySteam.get(participant.steamId);
    if (dm) {
      finishers.push({
        steamId: participant.steamId,
        dm,
        rating: resolveBestRatingSnapshot(
          participant.steamId,
          ratingsBySteam,
          regionSet,
        ),
        tieBreak: 0,
      });
    } else {
      noShows.push({ steamId: participant.steamId });
    }
  }

  for (const entry of finishers) {
    entry.tieBreak = rng();
  }

  finishers.sort((a, b) => {
    if (b.dm.score !== a.dm.score) {
      return b.dm.score - a.dm.score;
    }
    if (b.dm.damageGiven !== a.dm.damageGiven) {
      return b.dm.damageGiven - a.dm.damageGiven;
    }
    if (a.dm.deaths !== b.dm.deaths) {
      return a.dm.deaths - b.dm.deaths;
    }
    const aRated = a.rating !== null ? 0 : 1;
    const bRated = b.rating !== null ? 0 : 1;
    if (aRated !== bRated) {
      return aRated - bRated;
    }
    if (a.rating !== null && b.rating !== null) {
      if (b.rating.ordinal !== a.rating.ordinal) {
        return b.rating.ordinal - a.rating.ordinal;
      }
      if (b.rating.displayRating !== a.rating.displayRating) {
        return b.rating.displayRating - a.rating.displayRating;
      }
    }
    if (a.tieBreak !== b.tieBreak) {
      return a.tieBreak - b.tieBreak;
    }
    return a.steamId.localeCompare(b.steamId);
  });

  const seededNoShows = computeAutoSeeds(
    noShows,
    ratingsBySteam,
    selectedRegions,
    rng,
  );

  const result: SeededCupParticipant[] = [];
  for (const entry of finishers) {
    result.push({
      steamId: entry.steamId,
      seed: result.length + 1,
      seedOrdinalSnapshot: entry.rating?.ordinal ?? null,
      seedRatingSnapshot: entry.rating?.displayRating ?? null,
      seedRegionSnapshot: entry.rating?.region ?? null,
      matchesPlayedSnapshot: entry.rating?.matchesPlayed ?? 0,
    });
  }

  for (const noShow of seededNoShows) {
    result.push({
      ...noShow,
      seed: result.length + 1,
    });
  }

  return result;
}
