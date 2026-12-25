import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import {
  COMPETITION_EVENT_NOTIFY_CHANNEL,
  computeAutoSeeds,
  createCupCompetitionSchema,
  createDefaultCupBestOfRules,
  cupBestOfRulesSchema,
  cupManualResultSchema,
  cupVodRequestSchema,
  externalVodUrlSchema,
  findDownstreamAffectedMatches,
  generateDoubleElimBracket,
  generateSingleElimBracket,
  isValidRegion,
  normalizeMapSlug,
  planDownstreamCascadeReset,
  planMatchAdvancement,
  promoteWaitlistForBracket,
  steamId64Schema,
  updateCupCompetitionSchema,
  type AffectedDownstreamMatch,
  type BracketMatchState,
  type CupBestOf,
  type CupBestOfRules,
  type CupMatchBracketSection,
  type CupMatchStatus,
  type CupRatingSnapshotRow,
  type RegionSlug,
  type SeededCupParticipant,
} from "@warfork-ranked/shared";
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
  matches,
  matchParticipants,
  playerRatings,
  players,
} from "@warfork-ranked/db";
import {
  ACTIVE_COMPETITION_STATUSES,
  type HostPermissionRow,
  type ManageDb,
  type ManageErrorCode,
} from "./manageAuth.js";

export type OpResult<T = void> =
  | (T extends void ? { ok: true } : { ok: true; data: T })
  | {
      ok: false;
      code: ManageErrorCode;
      detail?: string;
      affected?: AffectedDownstreamMatch[];
      checkedInCount?: number;
      minPlayers?: number;
    };

function parseOptionalBestOf(raw: string): CupBestOf | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "default") return null;
  const n = Number.parseInt(trimmed, 10);
  if (n === 1 || n === 3 || n === 5) return n;
  return null;
}

function parseRequiredBestOf(raw: string, fallback: CupBestOf = 3): CupBestOf {
  const n = Number.parseInt(raw.trim(), 10);
  if (n === 1 || n === 3 || n === 5) return n;
  return fallback;
}

export function parseBestOfRulesFromForm(formData: FormData): CupBestOfRules {
  const raw = {
    defaultBestOf: parseRequiredBestOf(String(formData.get("defaultBestOf") ?? "3"), 3),
    quarterFinals: parseOptionalBestOf(String(formData.get("bo_quarterFinals") ?? "")),
    semiFinals: parseOptionalBestOf(String(formData.get("bo_semiFinals") ?? "")),
    thirdPlace: parseOptionalBestOf(String(formData.get("bo_thirdPlace") ?? "")),
    winnersSemiFinals: parseOptionalBestOf(String(formData.get("bo_winnersSemiFinals") ?? "")),
    winnersFinal: parseOptionalBestOf(String(formData.get("bo_winnersFinal") ?? "")),
    losersEarly: parseOptionalBestOf(String(formData.get("bo_losersEarly") ?? "")),
    losersSemiFinal: parseOptionalBestOf(String(formData.get("bo_losersSemiFinal") ?? "")),
    losersFinal: parseOptionalBestOf(String(formData.get("bo_losersFinal") ?? "")),
    grandFinal: parseOptionalBestOf(String(formData.get("bo_grandFinal") ?? "")),
    grandFinalReset: parseOptionalBestOf(String(formData.get("bo_grandFinalReset") ?? "")),
  };
  const parsed = cupBestOfRulesSchema.safeParse(raw);
  return parsed.success ? parsed.data : createDefaultCupBestOfRules(3);
}

/**
 * Parses a datetime-local (`YYYY-MM-DDTHH:mm`) or ISO string as UTC ISO string.
 */
export function parseUtcDateTimeInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    const dt = new Date(`${trimmed}:00Z`);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    const dt = new Date(`${trimmed}Z`);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  const dt = new Date(trimmed);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

export function formatDateTimeLocalUtc(date: Date | string): string {
  const dt = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toISOString().slice(0, 16);
}

async function verifyActiveDuelMaps(
  tx: ManageDb,
  mappoolSlugs: readonly string[],
): Promise<boolean> {
  if (mappoolSlugs.length === 0) return false;
  const rows = await tx
    .select({ slug: maps.slug })
    .from(maps)
    .where(
      and(
        eq(maps.isActive, true),
        sql`'duel' = ANY(${maps.gametypes})`,
        inArray(maps.slug, [...mappoolSlugs]),
      ),
    );
  const validSet = new Set(rows.map((r) => normalizeMapSlug(r.slug)));
  return mappoolSlugs.every((s) => validSet.has(normalizeMapSlug(s)));
}

async function emitCompetitionEvent(
  tx: ManageDb,
  payload: {
    competitionType: "cup";
    eventType:
      | "check_in_opened"
      | "match_ready"
      | "match_completed"
      | "competition_completed";
    competitionId: number;
    cupMatchId?: number;
    manualProvisionRequest?: boolean;
  },
): Promise<void> {
  const json = JSON.stringify(payload);
  await tx.execute(
    sql`SELECT pg_notify(${COMPETITION_EVENT_NOTIFY_CHANNEL}, ${json})`,
  );
}

export async function createCupCompetitionOp(
  tx: ManageDb,
  options: {
    actorSteamId: string;
    isStaff: boolean;
    hostPermission: HostPermissionRow | null;
    rawInput: unknown;
  },
): Promise<OpResult<{ id: number; slug: string }>> {
  const parsed = createCupCompetitionSchema.safeParse(options.rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      code: "invalid_input",
      detail: first ? `${first.path.join(".")}: ${first.message}` : undefined,
    };
  }
  const input = parsed.data;

  if (!options.isStaff) {
    const perm = options.hostPermission;
    if (!perm || !perm.isActive || !perm.allowedTypes.includes("cup")) {
      return { ok: false, code: "type_not_allowed" };
    }
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_create:${options.actorSteamId}`}))`,
    );
    const activeRows = await tx
      .select({ total: count() })
      .from(competitions)
      .where(
        and(
          eq(competitions.createdBySteamId, options.actorSteamId),
          inArray(competitions.status, [...ACTIVE_COMPETITION_STATUSES]),
        ),
      );
    const activeCount = Number(activeRows[0]?.total ?? 0);
    if (activeCount >= perm.maxActiveCompetitions) {
      return {
        ok: false,
        code: "max_active_reached",
        detail: `${activeCount}/${perm.maxActiveCompetitions} active competitions.`,
      };
    }
  }

  const slugRows = await tx
    .select({ id: competitions.id })
    .from(competitions)
    .where(eq(competitions.slug, input.slug))
    .limit(1);
  if (slugRows.length > 0) {
    return { ok: false, code: "slug_taken" };
  }

  const mapsValid = await verifyActiveDuelMaps(tx, input.mappoolSlugs);
  if (!mapsValid) {
    return { ok: false, code: "invalid_map" };
  }

  const startsAt = new Date(input.startsAt);
  const checkInClosesAt = new Date(startsAt.getTime());
  const checkInOpensAt = new Date(startsAt.getTime() - input.checkInMinutes * 60_000);
  const now = new Date();

  const inserted = await tx
    .insert(competitions)
    .values({
      slug: input.slug,
      type: "cup",
      title: input.title,
      description: input.description,
      gametype: "duel",
      superRegion: input.superRegion,
      regions: input.regions,
      mappoolSlugs: input.mappoolSlugs,
      startsAt,
      status: "draft",
      createdBySteamId: options.actorSteamId,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: competitions.id, slug: competitions.slug });

  const comp = inserted[0]!;
  await tx.insert(cupSettings).values({
    competitionId: comp.id,
    format: input.format,
    checkInOpensAt,
    checkInClosesAt,
    minPlayers: input.minPlayers,
    maxPlayers: input.maxPlayers,
    seedingMode: input.seedingMode,
    allowAnyMapAutoPull: input.allowAnyMapAutoPull,
    hasThirdPlaceMatch: input.hasThirdPlaceMatch,
    grandFinalReset: input.grandFinalReset,
    bestOfRulesJson: input.bestOfRules,
    autoProvisionServers: input.autoProvisionServers,
    updatedAt: now,
  });

  return { ok: true, data: comp };
}

export async function updateCupSettingsOp(
  tx: ManageDb,
  comp: {
    id: number;
    status: string;
    superRegion: string;
    regions: string[];
    startsAt: Date;
  },
  settings: {
    format: string;
    checkInOpensAt: Date;
    checkInClosesAt: Date;
    minPlayers: number;
    maxPlayers: number;
    bracketGeneratedAt: Date | null;
  },
  rawInput: unknown,
): Promise<OpResult> {
  const parsed = updateCupCompetitionSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      code: "invalid_input",
      detail: first ? `${first.path.join(".")}: ${first.message}` : undefined,
    };
  }
  const input = parsed.data;
  const locked = settings.bracketGeneratedAt !== null;

  if (
    locked &&
    (input.format !== undefined ||
      input.superRegion !== undefined ||
      input.regions !== undefined ||
      input.minPlayers !== undefined ||
      input.maxPlayers !== undefined ||
      input.seedingMode !== undefined ||
      input.hasThirdPlaceMatch !== undefined ||
      input.grandFinalReset !== undefined)
  ) {
    return { ok: false, code: "bracket_locked" };
  }

  const nextMin = input.minPlayers ?? settings.minPlayers;
  const nextMax = input.maxPlayers ?? settings.maxPlayers;
  if (nextMin > nextMax) {
    return {
      ok: false,
      code: "invalid_input",
      detail: "minPlayers cannot exceed maxPlayers",
    };
  }

  const nextFormat = input.format ?? settings.format;
  if (nextFormat === "double_elim" && input.hasThirdPlaceMatch === true) {
    return {
      ok: false,
      code: "invalid_input",
      detail: "3rd-place match is only available for single elimination cups",
    };
  }

  if (input.mappoolSlugs) {
    const validMaps = await verifyActiveDuelMaps(tx, input.mappoolSlugs);
    if (!validMaps) {
      return { ok: false, code: "invalid_map" };
    }
  }

  const now = new Date();
  const compUpdate: Record<string, unknown> = { updatedAt: now };
  if (input.title !== undefined) compUpdate.title = input.title;
  if (input.description !== undefined) compUpdate.description = input.description;
  if (input.superRegion !== undefined) compUpdate.superRegion = input.superRegion;
  if (input.regions !== undefined) compUpdate.regions = input.regions;
  if (input.mappoolSlugs !== undefined) compUpdate.mappoolSlugs = input.mappoolSlugs;

  const nextStartsAt = input.startsAt ? new Date(input.startsAt) : comp.startsAt;
  if (input.startsAt !== undefined) {
    compUpdate.startsAt = nextStartsAt;
  }

  await tx.update(competitions).set(compUpdate).where(eq(competitions.id, comp.id));

  const settingsUpdate: Record<string, unknown> = { updatedAt: now };
  if (input.format !== undefined) settingsUpdate.format = input.format;
  if (input.minPlayers !== undefined) settingsUpdate.minPlayers = input.minPlayers;
  if (input.maxPlayers !== undefined) settingsUpdate.maxPlayers = input.maxPlayers;
  if (input.seedingMode !== undefined) settingsUpdate.seedingMode = input.seedingMode;
  if (input.allowAnyMapAutoPull !== undefined)
    settingsUpdate.allowAnyMapAutoPull = input.allowAnyMapAutoPull;
  if (input.hasThirdPlaceMatch !== undefined)
    settingsUpdate.hasThirdPlaceMatch =
      nextFormat === "double_elim" ? false : input.hasThirdPlaceMatch;
  if (input.grandFinalReset !== undefined)
    settingsUpdate.grandFinalReset = input.grandFinalReset;
  if (input.bestOfRules !== undefined)
    settingsUpdate.bestOfRulesJson = input.bestOfRules;
  if (input.autoProvisionServers !== undefined)
    settingsUpdate.autoProvisionServers = input.autoProvisionServers;

  if (input.startsAt !== undefined || input.checkInMinutes !== undefined) {
    const prevCheckInMinutes = Math.max(
      5,
      Math.min(
        240,
        Math.round(
          (settings.checkInClosesAt.getTime() - settings.checkInOpensAt.getTime()) /
            60_000,
        ) || 30,
      ),
    );
    const checkInMinutes = input.checkInMinutes ?? prevCheckInMinutes;
    settingsUpdate.checkInClosesAt = new Date(nextStartsAt.getTime());
    settingsUpdate.checkInOpensAt = new Date(
      nextStartsAt.getTime() - checkInMinutes * 60_000,
    );
  }

  await tx
    .update(cupSettings)
    .set(settingsUpdate)
    .where(eq(cupSettings.competitionId, comp.id));

  return { ok: true };
}

async function loadRatingsBySteamMap(
  tx: ManageDb,
  steamIds: readonly string[],
  regions: readonly string[],
): Promise<Map<string, CupRatingSnapshotRow[]>> {
  const validRegions = regions.filter((r): r is RegionSlug => isValidRegion(r));
  const map = new Map<string, CupRatingSnapshotRow[]>();
  if (steamIds.length === 0 || validRegions.length === 0) return map;

  const rows = await tx
    .select({
      steamId: playerRatings.steamId,
      region: playerRatings.region,
      mu: playerRatings.mu,
      sigma: playerRatings.sigma,
      ordinal: playerRatings.ordinal,
      displayRating: playerRatings.displayRating,
      matchesPlayed: playerRatings.matchesPlayed,
      gametype: playerRatings.gametype,
      seasonId: playerRatings.seasonId,
      mapName: playerRatings.mapName,
    })
    .from(playerRatings)
    .where(
      and(
        inArray(playerRatings.steamId, [...steamIds]),
        eq(playerRatings.gametype, "duel"),
        eq(playerRatings.seasonId, "all-time"),
        eq(playerRatings.mapName, "all"),
        inArray(playerRatings.region, validRegions),
      ),
    );

  for (const row of rows) {
    const arr = map.get(row.steamId) ?? [];
    arr.push(row);
    map.set(row.steamId, arr);
  }
  return map;
}

export async function computeAutoSeedPreviewOp(
  tx: ManageDb,
  comp: { id: number; regions: string[] },
  settings: { maxPlayers: number },
  rng?: () => number,
): Promise<{
  participants: SeededCupParticipant[];
  namesBySteam: Map<string, string>;
}> {
  const regs = await tx
    .select({
      id: cupRegistrations.id,
      steamId: cupRegistrations.steamId,
      status: cupRegistrations.status,
      wasWaitlisted: cupRegistrations.wasWaitlisted,
      registeredAt: cupRegistrations.registeredAt,
    })
    .from(cupRegistrations)
    .where(eq(cupRegistrations.competitionId, comp.id))
    .orderBy(asc(cupRegistrations.registeredAt), asc(cupRegistrations.id));

  const checkedIn = regs.filter((r) => r.status === "checked_in");
  const baseList =
    checkedIn.length > 0
      ? promoteWaitlistForBracket(regs, settings.maxPlayers).promoted
      : regs.filter(
          (r) =>
            (r.status === "registered" || r.status === "waitlisted") &&
            !r.wasWaitlisted,
        );

  const steamIds = baseList.map((p) => p.steamId);
  const validRegions = comp.regions.filter((r): r is RegionSlug => isValidRegion(r));
  const [ratingsMap, playerRows] = await Promise.all([
    loadRatingsBySteamMap(tx, steamIds, validRegions),
    steamIds.length > 0
      ? tx
          .select({ steamId: players.steamId, latestName: players.latestName })
          .from(players)
          .where(inArray(players.steamId, steamIds))
      : Promise.resolve([]),
  ]);

  const seeded = computeAutoSeeds(
    baseList.map((p) => ({ steamId: p.steamId })),
    ratingsMap,
    validRegions,
    rng,
  );
  return {
    participants: seeded,
    namesBySteam: new Map(playerRows.map((p) => [p.steamId, p.latestName])),
  };
}

export async function applyAutoSeedsOp(
  tx: ManageDb,
  comp: { id: number; regions: string[] },
  settings: { maxPlayers: number; bracketGeneratedAt: Date | null },
  rng?: () => number,
): Promise<OpResult<{ count: number }>> {
  if (settings.bracketGeneratedAt !== null) {
    return { ok: false, code: "bracket_locked" };
  }
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_reg:${comp.id}`}))`,
  );
  const { participants } = await computeAutoSeedPreviewOp(tx, comp, settings, rng);
  const now = new Date();
  for (const p of participants) {
    await tx
      .update(cupRegistrations)
      .set({
        seed: p.seed,
        seedOrdinalSnapshot: p.seedOrdinalSnapshot,
        seedRatingSnapshot: p.seedRatingSnapshot,
        seedRegionSnapshot: p.seedRegionSnapshot,
        updatedAt: now,
      })
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          eq(cupRegistrations.steamId, p.steamId),
        ),
      );
  }
  await tx
    .update(cupSettings)
    .set({ seedingMode: "auto_ordinal", updatedAt: now })
    .where(eq(cupSettings.competitionId, comp.id));

  return { ok: true, data: { count: participants.length } };
}

export async function applyManualSeedsOp(
  tx: ManageDb,
  compId: number,
  bracketGeneratedAt: Date | null,
  orderedSteamIds: readonly string[],
): Promise<OpResult<{ count: number }>> {
  if (bracketGeneratedAt !== null) {
    return { ok: false, code: "bracket_locked" };
  }
  const uniqueOrder: string[] = [];
  const seen = new Set<string>();
  for (const raw of orderedSteamIds) {
    const parsed = steamId64Schema.safeParse(raw.trim());
    if (!parsed.success) {
      return { ok: false, code: "invalid_player" };
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      uniqueOrder.push(parsed.data);
    }
  }
  if (uniqueOrder.length === 0) {
    return { ok: false, code: "invalid_input", detail: "No players in seed list." };
  }

  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_reg:${compId}`}))`,
  );

  const existingRows = await tx
    .select({ steamId: cupRegistrations.steamId, status: cupRegistrations.status })
    .from(cupRegistrations)
    .where(
      and(
        eq(cupRegistrations.competitionId, compId),
        inArray(cupRegistrations.steamId, uniqueOrder),
      ),
    );
  const validSet = new Set(
    existingRows
      .filter((r) => r.status === "checked_in" || r.status === "registered" || r.status === "waitlisted")
      .map((r) => r.steamId),
  );

  const now = new Date();
  let seed = 1;
  for (const steamId of uniqueOrder) {
    if (!validSet.has(steamId)) continue;
    await tx
      .update(cupRegistrations)
      .set({ seed, updatedAt: now })
      .where(
        and(
          eq(cupRegistrations.competitionId, compId),
          eq(cupRegistrations.steamId, steamId),
        ),
      );
    seed++;
  }
  await tx
    .update(cupSettings)
    .set({ seedingMode: "manual", updatedAt: now })
    .where(eq(cupSettings.competitionId, compId));

  return { ok: true, data: { count: seed - 1 } };
}

export type LifecycleAction =
  | "publish_registration"
  | "open_check_in"
  | "close_check_in"
  | "reopen_registration"
  | "reopen_check_in"
  | "delay_start"
  | "generate_bracket"
  | "cancel";

export async function transitionCupLifecycleOp(
  tx: ManageDb,
  comp: {
    id: number;
    status: string;
    regions: string[];
    startsAt: Date;
  },
  settings: {
    format: string;
    minPlayers: number;
    maxPlayers: number;
    seedingMode: string;
    hasThirdPlaceMatch: boolean;
    grandFinalReset: boolean;
    bestOfRulesJson: CupBestOfRules;
    checkInOpensAt: Date;
    checkInClosesAt: Date;
    bracketGeneratedAt: Date | null;
  },
  action: LifecycleAction,
  options: {
    confirmUnderMin?: boolean;
    newStartsAt?: string | null;
    checkInMinutes?: number | null;
    rng?: () => number;
  } = {},
): Promise<OpResult<{ matchCount?: number }>> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_reg:${comp.id}`}))`,
  );

  const now = new Date();

  if (action === "cancel") {
    if (comp.status === "completed" || comp.status === "cancelled") {
      return { ok: false, code: "invalid_transition" };
    }
    await tx
      .update(competitions)
      .set({ status: "cancelled", completedAt: now, updatedAt: now })
      .where(eq(competitions.id, comp.id));
    await tx
      .update(cupMatches)
      .set({ serverId: null, updatedAt: now })
      .where(
        and(
          eq(cupMatches.competitionId, comp.id),
          inArray(cupMatches.status, ["ready", "in_progress"]),
        ),
      );
    return { ok: true, data: {} };
  }

  if (action === "publish_registration") {
    if (comp.status !== "draft") {
      return { ok: false, code: "invalid_transition" };
    }
    await tx
      .update(competitions)
      .set({ status: "registration", updatedAt: now })
      .where(eq(competitions.id, comp.id));
    return { ok: true, data: {} };
  }

  if (action === "open_check_in" || action === "reopen_check_in") {
    if (
      settings.bracketGeneratedAt !== null ||
      (comp.status !== "registration" && comp.status !== "check_in_closed")
    ) {
      return { ok: false, code: "invalid_transition" };
    }
    await tx
      .update(competitions)
      .set({ status: "check_in", updatedAt: now })
      .where(eq(competitions.id, comp.id));
    await emitCompetitionEvent(tx, {
      competitionType: "cup",
      eventType: "check_in_opened",
      competitionId: comp.id,
    });
    return { ok: true, data: {} };
  }

  if (action === "reopen_registration") {
    if (
      settings.bracketGeneratedAt !== null ||
      (comp.status !== "check_in" && comp.status !== "check_in_closed")
    ) {
      return { ok: false, code: "invalid_transition" };
    }
    await tx
      .update(competitions)
      .set({ status: "registration", updatedAt: now })
      .where(eq(competitions.id, comp.id));
    return { ok: true, data: {} };
  }

  if (action === "close_check_in") {
    if (settings.bracketGeneratedAt !== null || comp.status !== "check_in") {
      return { ok: false, code: "invalid_transition" };
    }
    await tx
      .update(competitions)
      .set({ status: "check_in_closed", updatedAt: now })
      .where(eq(competitions.id, comp.id));
    return { ok: true, data: {} };
  }

  if (action === "delay_start") {
    if (
      settings.bracketGeneratedAt !== null ||
      (comp.status !== "registration" &&
        comp.status !== "check_in" &&
        comp.status !== "check_in_closed")
    ) {
      return { ok: false, code: "invalid_transition" };
    }
    const iso = options.newStartsAt ? parseUtcDateTimeInput(options.newStartsAt) : null;
    if (!iso) {
      return { ok: false, code: "invalid_input", detail: "Provide a valid UTC start time." };
    }
    const newStart = new Date(iso);
    const prevMins = Math.max(
      5,
      Math.min(
        240,
        Math.round(
          (settings.checkInClosesAt.getTime() - settings.checkInOpensAt.getTime()) /
            60_000,
        ) || 30,
      ),
    );
    const mins =
      options.checkInMinutes && options.checkInMinutes >= 5 && options.checkInMinutes <= 240
        ? options.checkInMinutes
        : prevMins;
    await tx
      .update(competitions)
      .set({ startsAt: newStart, updatedAt: now })
      .where(eq(competitions.id, comp.id));
    await tx
      .update(cupSettings)
      .set({
        checkInOpensAt: new Date(newStart.getTime() - mins * 60_000),
        checkInClosesAt: newStart,
        updatedAt: now,
      })
      .where(eq(cupSettings.competitionId, comp.id));
    return { ok: true, data: {} };
  }

  // generate_bracket
  if (settings.bracketGeneratedAt !== null) {
    return { ok: false, code: "bracket_locked" };
  }
  if (comp.status !== "check_in_closed") {
    return { ok: false, code: "invalid_transition" };
  }

  const allRegs = await tx
    .select({
      id: cupRegistrations.id,
      steamId: cupRegistrations.steamId,
      status: cupRegistrations.status,
      wasWaitlisted: cupRegistrations.wasWaitlisted,
      seed: cupRegistrations.seed,
      registeredAt: cupRegistrations.registeredAt,
    })
    .from(cupRegistrations)
    .where(eq(cupRegistrations.competitionId, comp.id))
    .orderBy(asc(cupRegistrations.registeredAt), asc(cupRegistrations.id));

  const promotion = promoteWaitlistForBracket(allRegs, settings.maxPlayers);
  const checkedInCount = promotion.promoted.length;

  if (checkedInCount < 2) {
    return {
      ok: false,
      code: "below_min_players",
      detail: "At least 2 checked-in players are required to generate a bracket.",
      checkedInCount,
      minPlayers: settings.minPlayers,
    };
  }

  if (checkedInCount < settings.minPlayers && !options.confirmUnderMin) {
    return {
      ok: false,
      code: "below_min_players",
      checkedInCount,
      minPlayers: settings.minPlayers,
    };
  }

  // Determine final seeding order
  let seededParticipants: Array<{ steamId: string; seed: number }>;
  const hasAllManualSeeds =
    settings.seedingMode === "manual" ||
    promotion.promoted.every((p) => typeof p.seed === "number" && p.seed > 0);

  if (settings.seedingMode === "auto_ordinal" && !hasAllManualSeeds) {
    const validRegions = comp.regions.filter((r): r is RegionSlug => isValidRegion(r));
    const ratingsMap = await loadRatingsBySteamMap(
      tx,
      promotion.promoted.map((p) => p.steamId),
      validRegions,
    );
    const autoSeeded = computeAutoSeeds(
      promotion.promoted.map((p) => ({ steamId: p.steamId })),
      ratingsMap,
      validRegions,
      options.rng,
    );
    for (const s of autoSeeded) {
      await tx
        .update(cupRegistrations)
        .set({
          seed: s.seed,
          seedOrdinalSnapshot: s.seedOrdinalSnapshot,
          seedRatingSnapshot: s.seedRatingSnapshot,
          seedRegionSnapshot: s.seedRegionSnapshot,
          updatedAt: now,
        })
        .where(
          and(
            eq(cupRegistrations.competitionId, comp.id),
            eq(cupRegistrations.steamId, s.steamId),
          ),
        );
    }
    seededParticipants = autoSeeded.map((s) => ({ steamId: s.steamId, seed: s.seed }));
  } else {
    const sorted = [...promotion.promoted].sort((a, b) => {
      const sa = a.seed ?? Number.MAX_SAFE_INTEGER;
      const sb = b.seed ?? Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
      return a.registeredAt.getTime() - b.registeredAt.getTime();
    });
    seededParticipants = sorted.map((p, idx) => ({ steamId: p.steamId, seed: idx + 1 }));
    for (const s of seededParticipants) {
      await tx
        .update(cupRegistrations)
        .set({ seed: s.seed, updatedAt: now })
        .where(
          and(
            eq(cupRegistrations.competitionId, comp.id),
            eq(cupRegistrations.steamId, s.steamId),
          ),
        );
    }
  }

  // Mark non-checked-in registered/waitlisted players as no_show
  const noShowIds = promotion.notCheckedIn
    .filter((r) => r.status === "registered" || r.status === "waitlisted")
    .map((r) => r.id);
  if (noShowIds.length > 0) {
    await tx
      .update(cupRegistrations)
      .set({ status: "no_show", seed: null, updatedAt: now })
      .where(inArray(cupRegistrations.id, noShowIds));
  }

  const generated =
    settings.format === "double_elim"
      ? generateDoubleElimBracket(seededParticipants, {
          bestOfRules: settings.bestOfRulesJson,
          grandFinalReset: settings.grandFinalReset,
        })
      : generateSingleElimBracket(seededParticipants, {
          bestOfRules: settings.bestOfRulesJson,
          hasThirdPlaceMatch: settings.hasThirdPlaceMatch,
        });

  const insertedMatches = await tx
    .insert(cupMatches)
    .values(
      generated.map((m) => ({
        competitionId: comp.id,
        matchKey: m.matchKey,
        bracketSection: m.bracketSection,
        roundNumber: m.roundNumber,
        matchOrder: m.matchOrder,
        stageLabel: m.stageLabel,
        bestOf: m.bestOf,
        status: m.status,
        player1SteamId: m.player1SteamId,
        player1Seed: m.player1Seed,
        player1Wins: 0,
        player2SteamId: m.player2SteamId,
        player2Seed: m.player2Seed,
        player2Wins: 0,
        winnerSteamId: m.winnerSteamId,
        loserSteamId: m.loserSteamId,
        readyAt: m.status === "ready" ? now : null,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .returning({ id: cupMatches.id, matchKey: cupMatches.matchKey, status: cupMatches.status });

  const idByKey = new Map(insertedMatches.map((m) => [m.matchKey, m.id]));

  // Wire nextWinnerMatchId / nextLoserMatchId references
  for (const m of generated) {
    const dbId = idByKey.get(m.matchKey);
    if (!dbId) continue;
    const nextWinnerMatchId = m.nextWinnerMatchKey
      ? (idByKey.get(m.nextWinnerMatchKey) ?? null)
      : null;
    const nextLoserMatchId = m.nextLoserMatchKey
      ? (idByKey.get(m.nextLoserMatchKey) ?? null)
      : null;
    if (nextWinnerMatchId !== null || nextLoserMatchId !== null) {
      await tx
        .update(cupMatches)
        .set({
          nextWinnerMatchId,
          nextWinnerSlot: nextWinnerMatchId !== null ? m.nextWinnerSlot : null,
          nextLoserMatchId,
          nextLoserSlot: nextLoserMatchId !== null ? m.nextLoserSlot : null,
        })
        .where(eq(cupMatches.id, dbId));
    }
  }

  await tx
    .update(cupSettings)
    .set({ bracketGeneratedAt: now, updatedAt: now })
    .where(eq(cupSettings.competitionId, comp.id));

  await tx
    .update(competitions)
    .set({ status: "in_progress", startedAt: now, updatedAt: now })
    .where(eq(competitions.id, comp.id));

  for (const m of insertedMatches) {
    if (m.status === "ready") {
      await emitCompetitionEvent(tx, {
        competitionType: "cup",
        eventType: "match_ready",
        competitionId: comp.id,
        cupMatchId: m.id,
      });
    }
  }

  return { ok: true, data: { matchCount: insertedMatches.length } };
}

export async function manageRosterOp(
  tx: ManageDb,
  comp: { id: number; status: string },
  settings: { maxPlayers: number; bracketGeneratedAt: Date | null },
  action:
    | "add_player"
    | "check_in_player"
    | "uncheck_in_player"
    | "remove_player"
    | "dq_player"
    | "reinstate_player",
  rawSteamId: string,
): Promise<OpResult> {
  const parsed = steamId64Schema.safeParse(rawSteamId.trim());
  if (!parsed.success) {
    return { ok: false, code: "invalid_player" };
  }
  const steamId = parsed.data;
  const now = new Date();

  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_reg:${comp.id}`}))`,
  );

  const existingRows = await tx
    .select()
    .from(cupRegistrations)
    .where(
      and(
        eq(cupRegistrations.competitionId, comp.id),
        eq(cupRegistrations.steamId, steamId),
      ),
    )
    .limit(1);
  const existing = existingRows[0] ?? null;

  if (action === "add_player") {
    if (settings.bracketGeneratedAt !== null) {
      return { ok: false, code: "bracket_locked" };
    }
    const mainRows = await tx
      .select({ total: count() })
      .from(cupRegistrations)
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          eq(cupRegistrations.wasWaitlisted, false),
          inArray(cupRegistrations.status, ["registered", "checked_in"]),
        ),
      );
    const isWaitlisted = Number(mainRows[0]?.total ?? 0) >= settings.maxPlayers;
    if (existing) {
      await tx
        .update(cupRegistrations)
        .set({
          status: isWaitlisted ? "waitlisted" : "registered",
          wasWaitlisted: isWaitlisted,
          seed: null,
          checkedInAt: null,
          updatedAt: now,
        })
        .where(eq(cupRegistrations.id, existing.id));
    } else {
      await tx.insert(cupRegistrations).values({
        competitionId: comp.id,
        steamId,
        status: isWaitlisted ? "waitlisted" : "registered",
        wasWaitlisted: isWaitlisted,
        registeredAt: now,
        updatedAt: now,
      });
    }
    return { ok: true };
  }

  if (!existing) {
    return { ok: false, code: "invalid_player", detail: "Player is not on the roster." };
  }

  if (action === "remove_player") {
    if (settings.bracketGeneratedAt !== null) {
      return { ok: false, code: "bracket_locked" };
    }
    await tx.delete(cupRegistrations).where(eq(cupRegistrations.id, existing.id));
    return { ok: true };
  }

  if (action === "check_in_player") {
    if (settings.bracketGeneratedAt !== null) {
      return { ok: false, code: "bracket_locked" };
    }
    await tx
      .update(cupRegistrations)
      .set({ status: "checked_in", checkedInAt: now, updatedAt: now })
      .where(eq(cupRegistrations.id, existing.id));
    return { ok: true };
  }

  if (action === "uncheck_in_player") {
    if (settings.bracketGeneratedAt !== null) {
      return { ok: false, code: "bracket_locked" };
    }
    await tx
      .update(cupRegistrations)
      .set({
        status: existing.wasWaitlisted ? "waitlisted" : "registered",
        checkedInAt: null,
        updatedAt: now,
      })
      .where(eq(cupRegistrations.id, existing.id));
    return { ok: true };
  }

  if (action === "dq_player") {
    await tx
      .update(cupRegistrations)
      .set({
        status: "disqualified",
        seed: settings.bracketGeneratedAt === null ? null : existing.seed,
        updatedAt: now,
      })
      .where(eq(cupRegistrations.id, existing.id));
    return { ok: true };
  }

  // reinstate_player
  await tx
    .update(cupRegistrations)
    .set({
      status: existing.wasWaitlisted ? "waitlisted" : "registered",
      checkedInAt: null,
      updatedAt: now,
    })
    .where(eq(cupRegistrations.id, existing.id));
  return { ok: true };
}

export async function manageCoAdminOp(
  tx: ManageDb,
  comp: { id: number; createdBySteamId: string },
  actor: { steamId: string; isStaff: boolean; isCreator: boolean },
  action: "add_admin" | "remove_admin",
  rawSteamId: string,
): Promise<OpResult> {
  if (!actor.isStaff && !actor.isCreator) {
    return { ok: false, code: "creator_only" };
  }
  const parsed = steamId64Schema.safeParse(rawSteamId.trim());
  if (!parsed.success) {
    return { ok: false, code: "invalid_player" };
  }
  const target = parsed.data;
  if (action === "add_admin") {
    await tx
      .insert(competitionAdmins)
      .values({
        competitionId: comp.id,
        steamId: target,
        addedBySteamId: actor.steamId,
      })
      .onConflictDoNothing();
  } else {
    await tx
      .delete(competitionAdmins)
      .where(
        and(
          eq(competitionAdmins.competitionId, comp.id),
          eq(competitionAdmins.steamId, target),
        ),
      );
  }
  return { ok: true };
}

export async function unbindDiscordChannelOp(
  tx: ManageDb,
  compId: number,
  channelId: string,
): Promise<OpResult> {
  const cleaned = channelId.trim();
  if (!/^\d{5,32}$/.test(cleaned)) {
    return { ok: false, code: "invalid_input" };
  }
  await tx
    .delete(competitionDiscordChannels)
    .where(
      and(
        eq(competitionDiscordChannels.competitionId, compId),
        eq(competitionDiscordChannels.channelId, cleaned),
      ),
    );
  return { ok: true };
}

function toBracketStates(
  rows: ReadonlyArray<typeof cupMatches.$inferSelect>,
): BracketMatchState[] {
  const keyById = new Map(rows.map((r) => [r.id, r.matchKey]));
  return rows.map((r) => ({
    matchKey: r.matchKey,
    bracketSection: r.bracketSection as CupMatchBracketSection,
    roundNumber: r.roundNumber,
    matchOrder: r.matchOrder,
    stageLabel: r.stageLabel,
    bestOf: r.bestOf as CupBestOf,
    status: r.status as CupMatchStatus,
    player1SteamId: r.player1SteamId,
    player1Seed: r.player1Seed,
    player1Wins: r.player1Wins,
    player2SteamId: r.player2SteamId,
    player2Seed: r.player2Seed,
    player2Wins: r.player2Wins,
    winnerSteamId: r.winnerSteamId,
    loserSteamId: r.loserSteamId,
    nextWinnerMatchKey: r.nextWinnerMatchId
      ? (keyById.get(r.nextWinnerMatchId) ?? null)
      : null,
    nextWinnerSlot: (r.nextWinnerSlot === 1 || r.nextWinnerSlot === 2
      ? r.nextWinnerSlot
      : null) as 1 | 2 | null,
    nextLoserMatchKey: r.nextLoserMatchId
      ? (keyById.get(r.nextLoserMatchId) ?? null)
      : null,
    nextLoserSlot: (r.nextLoserSlot === 1 || r.nextLoserSlot === 2
      ? r.nextLoserSlot
      : null) as 1 | 2 | null,
  }));
}

export async function applyCupMatchResultOp(
  tx: ManageDb,
  comp: { id: number; status: string },
  settings: { grandFinalReset: boolean },
  actorSteamId: string,
  rawInput: unknown,
): Promise<OpResult<{ affectedCount: number; competitionCompleted: boolean }>> {
  const parsed = cupManualResultSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      code: "invalid_input",
      detail: first ? `${first.path.join(".")}: ${first.message}` : undefined,
    };
  }
  const input = parsed.data;
  const now = new Date();

  const allMatches = await tx
    .select()
    .from(cupMatches)
    .where(eq(cupMatches.competitionId, comp.id))
    .orderBy(asc(cupMatches.id));

  const target = allMatches.find((m) => m.id === input.cupMatchId);
  if (!target) {
    return { ok: false, code: "match_not_found" };
  }
  if (!target.player1SteamId || !target.player2SteamId) {
    return {
      ok: false,
      code: "invalid_input",
      detail: "Match does not have both players assigned yet.",
    };
  }

  const p1 = target.player1SteamId;
  const p2 = target.player2SteamId;
  const winsNeeded = Math.ceil(target.bestOf / 2);

  let nextGames: Array<{
    action: "insert_score" | "insert_link" | "delete";
    deleteId?: number;
    matchId?: number | null;
    mapName?: string | null;
    player1Score?: number | null;
    player2Score?: number | null;
    winnerSteamId?: string;
    forfeit?: boolean;
    playedAt?: Date;
  }> = [];

  const existingGames = await tx
    .select()
    .from(cupMatchGames)
    .where(eq(cupMatchGames.cupMatchId, target.id))
    .orderBy(asc(cupMatchGames.gameNumber), asc(cupMatchGames.id));

  let isWalkover = target.isWalkover;
  let desiredWinner: string | null = null;
  let p1Wins = 0;
  let p2Wins = 0;

  if (input.mode === "manual_score") {
    isWalkover = false;
    nextGames = input.games.map((g) => {
      const winnerSteamId = g.winnerSlot === 1 ? p1 : p2;
      if (winnerSteamId === p1) p1Wins++;
      else p2Wins++;
      return {
        action: "insert_score",
        mapName: g.mapName ?? null,
        player1Score: g.player1Score,
        player2Score: g.player2Score,
        winnerSteamId,
        forfeit: g.forfeit,
        playedAt: now,
      };
    });
    if (p1Wins >= winsNeeded) desiredWinner = p1;
    else if (p2Wins >= winsNeeded) desiredWinner = p2;
  } else if (input.mode === "link_match") {
    const alreadyUsed = await tx
      .select({ id: cupMatchGames.id })
      .from(cupMatchGames)
      .where(eq(cupMatchGames.matchId, input.matchId))
      .limit(1);
    if (alreadyUsed.length > 0) {
      return { ok: false, code: "linked_match_used" };
    }
    const matchRows = await tx
      .select({
        id: matches.id,
        gametype: matches.gametype,
        mapName: matches.mapName,
        forfeit: matches.forfeit,
        winnerTeam: matches.winnerTeam,
        endedAt: matches.endedAt,
      })
      .from(matches)
      .where(eq(matches.id, input.matchId))
      .limit(1);
    const linked = matchRows[0];
    if (!linked || linked.gametype !== "duel" || linked.winnerTeam === null) {
      return { ok: false, code: "linked_match_invalid" };
    }
    const parts = await tx
      .select({
        steamId: matchParticipants.steamId,
        teamIndex: matchParticipants.teamIndex,
        isBot: matchParticipants.isBot,
        score: matchParticipants.score,
      })
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, input.matchId));
    const humans = parts.filter((p) => !p.isBot && p.steamId);
    if (humans.length !== 2) {
      return { ok: false, code: "linked_match_invalid" };
    }
    const hp1 = humans.find((h) => h.steamId === p1);
    const hp2 = humans.find((h) => h.steamId === p2);
    if (!hp1 || !hp2) {
      return { ok: false, code: "linked_match_invalid" };
    }
    const winner =
      hp1.teamIndex === linked.winnerTeam
        ? p1
        : hp2.teamIndex === linked.winnerTeam
          ? p2
          : null;
    if (!winner) {
      return { ok: false, code: "linked_match_invalid" };
    }
    nextGames = [
      {
        action: "insert_link",
        matchId: linked.id,
        mapName: linked.mapName,
        player1Score: hp1.score,
        player2Score: hp2.score,
        winnerSteamId: winner,
        forfeit: linked.forfeit,
        playedAt: linked.endedAt,
      },
    ];
    for (const g of existingGames) {
      if (g.winnerSteamId === p1) p1Wins++;
      else if (g.winnerSteamId === p2) p2Wins++;
    }
    if (winner === p1) p1Wins++;
    else p2Wins++;
    if (p1Wins >= winsNeeded) desiredWinner = p1;
    else if (p2Wins >= winsNeeded) desiredWinner = p2;
  } else if (input.mode === "unlink_game") {
    const found = existingGames.find((g) => g.id === input.cupMatchGameId);
    if (!found) {
      return { ok: false, code: "game_not_found" };
    }
    nextGames = [{ action: "delete", deleteId: found.id }];
    for (const g of existingGames) {
      if (g.id === found.id) continue;
      if (g.winnerSteamId === p1) p1Wins++;
      else if (g.winnerSteamId === p2) p2Wins++;
    }
    if (p1Wins >= winsNeeded) desiredWinner = p1;
    else if (p2Wins >= winsNeeded) desiredWinner = p2;
    isWalkover = false;
  } else {
    // walkover
    isWalkover = true;
    desiredWinner = input.winnerSlot === 1 ? p1 : p2;
    p1Wins = desiredWinner === p1 ? winsNeeded : 0;
    p2Wins = desiredWinner === p2 ? winsNeeded : 0;
  }

  const prevWinner = target.winnerSteamId;
  const winnerChanged =
    target.status === "completed" && prevWinner !== desiredWinner;

  const states = toBracketStates(allMatches);
  let affected: AffectedDownstreamMatch[] = [];
  if (winnerChanged) {
    affected = findDownstreamAffectedMatches(states, target.matchKey);
    if (affected.length > 0 && !input.confirmCascadeReset) {
      return {
        ok: false,
        code: "cascade_confirm_required",
        affected,
      };
    }
  }

  // Persist cup_match_games changes
  if (input.mode === "manual_score") {
    await tx.delete(cupMatchGames).where(eq(cupMatchGames.cupMatchId, target.id));
    let gameNum = 1;
    for (const g of nextGames) {
      await tx.insert(cupMatchGames).values({
        cupMatchId: target.id,
        competitionId: comp.id,
        gameNumber: gameNum++,
        matchId: null,
        mapName: g.mapName ?? null,
        player1Score: g.player1Score ?? null,
        player2Score: g.player2Score ?? null,
        winnerSteamId: g.winnerSteamId!,
        forfeit: Boolean(g.forfeit),
        source: "manual_score",
        recordedBySteamId: actorSteamId,
        playedAt: g.playedAt ?? now,
        createdAt: now,
      });
    }
  } else if (input.mode === "link_match") {
    const g = nextGames[0]!;
    const maxGameNum = existingGames.reduce(
      (max, row) => Math.max(max, row.gameNumber),
      0,
    );
    await tx.insert(cupMatchGames).values({
      cupMatchId: target.id,
      competitionId: comp.id,
      gameNumber: maxGameNum + 1,
      matchId: g.matchId!,
      mapName: g.mapName ?? null,
      player1Score: g.player1Score ?? null,
      player2Score: g.player2Score ?? null,
      winnerSteamId: g.winnerSteamId!,
      forfeit: Boolean(g.forfeit),
      source: "manual_linked",
      recordedBySteamId: actorSteamId,
      playedAt: g.playedAt ?? now,
      createdAt: now,
    });
  } else if (input.mode === "unlink_game") {
    await tx
      .delete(cupMatchGames)
      .where(
        and(
          eq(cupMatchGames.id, nextGames[0]!.deleteId!),
          eq(cupMatchGames.cupMatchId, target.id),
        ),
      );
  }

  const rowByKey = new Map(allMatches.map((m) => [m.matchKey, m]));
  const updatedStates = [...states];

  // Apply downstream cascade reset if the completed winner changed or cleared
  if (winnerChanged && affected.length > 0) {
    const resetPlan = planDownstreamCascadeReset(updatedStates, target.matchKey);
    const resetIds: number[] = [];
    for (const u of resetPlan.updates) {
      const dbRow = rowByKey.get(u.matchKey);
      if (!dbRow) continue;
      resetIds.push(dbRow.id);
      await tx
        .update(cupMatches)
        .set({
          status: u.status,
          player1SteamId: u.player1SteamId,
          player1Seed: u.player1Seed,
          player1Wins: 0,
          player2SteamId: u.player2SteamId,
          player2Seed: u.player2Seed,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
          isWalkover: false,
          manualOverride: false,
          serverId: null,
          serverProvisionedAt: null,
          readyAt: null,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        })
        .where(eq(cupMatches.id, dbRow.id));

      const sIdx = updatedStates.findIndex((s) => s.matchKey === u.matchKey);
      if (sIdx >= 0) {
        updatedStates[sIdx] = {
          ...updatedStates[sIdx]!,
          status: u.status,
          player1SteamId: u.player1SteamId,
          player1Seed: u.player1Seed,
          player1Wins: 0,
          player2SteamId: u.player2SteamId,
          player2Seed: u.player2Seed,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
        };
      }
    }
    if (resetIds.length > 0) {
      await tx
        .delete(cupMatchGames)
        .where(inArray(cupMatchGames.cupMatchId, resetIds));
    }

    if (comp.status === "completed") {
      await tx
        .update(competitions)
        .set({
          status: "in_progress",
          winnerSteamId: null,
          runnerUpSteamId: null,
          thirdPlaceSteamId: null,
          completedAt: null,
          updatedAt: now,
        })
        .where(eq(competitions.id, comp.id));
    }
  }

  let competitionCompleted = false;
  const adminNoteVal =
    input.adminNote !== undefined ? input.adminNote : target.adminNote;

  if (desiredWinner !== null) {
    const plan = planMatchAdvancement(
      updatedStates,
      target.matchKey,
      desiredWinner,
      { grandFinalReset: settings.grandFinalReset },
    );

    for (const u of plan.updates) {
      const dbRow = rowByKey.get(u.matchKey);
      if (!dbRow) continue;
      const isSource = u.matchKey === target.matchKey;
      await tx
        .update(cupMatches)
        .set({
          status: u.status,
          player1SteamId: u.player1SteamId,
          player1Seed: u.player1Seed,
          player2SteamId: u.player2SteamId,
          player2Seed: u.player2Seed,
          winnerSteamId: u.winnerSteamId,
          loserSteamId: u.loserSteamId,
          ...(isSource
            ? {
                player1Wins: p1Wins,
                player2Wins: p2Wins,
                isWalkover,
                manualOverride: true,
                adminNote: adminNoteVal,
                serverId: null,
                completedAt: now,
              }
            : {
                readyAt:
                  u.status === "ready" && dbRow.status !== "ready"
                    ? now
                    : dbRow.readyAt,
              }),
          updatedAt: now,
        })
        .where(eq(cupMatches.id, dbRow.id));

      if (u.status === "ready" && !isSource) {
        await emitCompetitionEvent(tx, {
          competitionType: "cup",
          eventType: "match_ready",
          competitionId: comp.id,
          cupMatchId: dbRow.id,
        });
      }
    }

    await emitCompetitionEvent(tx, {
      competitionType: "cup",
      eventType: "match_completed",
      competitionId: comp.id,
      cupMatchId: target.id,
    });

    if (plan.competitionCompleted && plan.podium) {
      competitionCompleted = true;
      await tx
        .update(competitions)
        .set({
          status: "completed",
          winnerSteamId: plan.podium.winnerSteamId,
          runnerUpSteamId: plan.podium.runnerUpSteamId,
          thirdPlaceSteamId: plan.podium.thirdPlaceSteamId,
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(competitions.id, comp.id));

      await emitCompetitionEvent(tx, {
        competitionType: "cup",
        eventType: "competition_completed",
        competitionId: comp.id,
        cupMatchId: target.id,
      });
    }
  } else {
    const remainingCount = p1Wins + p2Wins;
    const nextStatus: CupMatchStatus = remainingCount > 0 ? "in_progress" : "ready";
    await tx
      .update(cupMatches)
      .set({
        status: nextStatus,
        player1Wins: p1Wins,
        player2Wins: p2Wins,
        winnerSteamId: null,
        loserSteamId: null,
        isWalkover: false,
        manualOverride: true,
        adminNote: adminNoteVal,
        completedAt: null,
        updatedAt: now,
      })
      .where(eq(cupMatches.id, target.id));
  }

  return {
    ok: true,
    data: { affectedCount: affected.length, competitionCompleted },
  };
}

export async function updateMatchBestOfOp(
  tx: ManageDb,
  compId: number,
  options: {
    scope: "match" | "round";
    cupMatchId?: number;
    bracketSection?: string;
    roundNumber?: number;
    bestOf: number;
  },
): Promise<OpResult> {
  if (options.bestOf !== 1 && options.bestOf !== 3 && options.bestOf !== 5) {
    return { ok: false, code: "invalid_input" };
  }
  const now = new Date();
  if (options.scope === "match") {
    if (!options.cupMatchId || options.cupMatchId <= 0) {
      return { ok: false, code: "match_not_found" };
    }
    const updated = await tx
      .update(cupMatches)
      .set({ bestOf: options.bestOf, updatedAt: now })
      .where(
        and(
          eq(cupMatches.id, options.cupMatchId),
          eq(cupMatches.competitionId, compId),
        ),
      )
      .returning({ id: cupMatches.id });
    if (updated.length === 0) {
      return { ok: false, code: "match_not_found" };
    }
    return { ok: true };
  }

  if (
    !options.bracketSection ||
    !options.roundNumber ||
    !Number.isSafeInteger(options.roundNumber)
  ) {
    return { ok: false, code: "invalid_input" };
  }
  await tx
    .update(cupMatches)
    .set({ bestOf: options.bestOf, updatedAt: now })
    .where(
      and(
        eq(cupMatches.competitionId, compId),
        eq(cupMatches.bracketSection, options.bracketSection),
        eq(cupMatches.roundNumber, options.roundNumber),
      ),
    );
  return { ok: true };
}

export async function updateMatchExternalVodUrlOp(
  tx: ManageDb,
  compId: number,
  cupMatchId: number,
  rawUrl: string,
): Promise<OpResult> {
  const trimmed = rawUrl.trim();
  let finalUrl: string | null = null;
  if (trimmed.length > 0) {
    const parsed = externalVodUrlSchema.safeParse(trimmed);
    if (!parsed.success) {
      return {
        ok: false,
        code: "invalid_input",
        detail: parsed.error.issues[0]?.message,
      };
    }
    finalUrl = parsed.data;
  }

  const updated = await tx
    .update(cupMatches)
    .set({ externalVodUrl: finalUrl, updatedAt: new Date() })
    .where(
      and(
        eq(cupMatches.id, cupMatchId),
        eq(cupMatches.competitionId, compId),
      ),
    )
    .returning({ id: cupMatches.id });
  if (updated.length === 0) {
    return { ok: false, code: "match_not_found" };
  }
  return { ok: true };
}

export async function requestMatchServerProvisionOp(
  tx: ManageDb,
  compId: number,
  cupMatchId: number,
): Promise<OpResult> {
  const rows = await tx
    .select({
      id: cupMatches.id,
      status: cupMatches.status,
      player1SteamId: cupMatches.player1SteamId,
      player2SteamId: cupMatches.player2SteamId,
    })
    .from(cupMatches)
    .where(
      and(
        eq(cupMatches.id, cupMatchId),
        eq(cupMatches.competitionId, compId),
      ),
    )
    .limit(1);
  const m = rows[0];
  if (!m) {
    return { ok: false, code: "match_not_found" };
  }
  if (
    (m.status !== "ready" && m.status !== "in_progress") ||
    !m.player1SteamId ||
    !m.player2SteamId
  ) {
    return { ok: false, code: "provision_unavailable" };
  }

  await emitCompetitionEvent(tx, {
    competitionType: "cup",
    eventType: "match_ready",
    competitionId: compId,
    cupMatchId: m.id,
    manualProvisionRequest: true,
  });

  return { ok: true };
}

export async function enqueueCupVodRenderOp(
  tx: ManageDb,
  compId: number,
  actorSteamId: string,
  rawInput: unknown,
): Promise<OpResult<{ vodId: number }>> {
  const parsed = cupVodRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      code: "invalid_input",
      detail: first ? `${first.path.join(".")}: ${first.message}` : undefined,
    };
  }
  const input = parsed.data;

  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('warfork_cup_vod_enqueue'))`,
  );

  const matchRows = await tx
    .select({
      id: cupMatches.id,
      player1SteamId: cupMatches.player1SteamId,
      player2SteamId: cupMatches.player2SteamId,
    })
    .from(cupMatches)
    .where(
      and(
        eq(cupMatches.id, input.cupMatchId),
        eq(cupMatches.competitionId, compId),
      ),
    )
    .limit(1);
  const match = matchRows[0];
  if (!match) {
    return { ok: false, code: "match_not_found" };
  }

  const games = await tx
    .select({
      matchId: cupMatchGames.matchId,
      gameNumber: cupMatchGames.gameNumber,
    })
    .from(cupMatchGames)
    .where(eq(cupMatchGames.cupMatchId, match.id))
    .orderBy(asc(cupMatchGames.gameNumber), asc(cupMatchGames.id));

  const linkedIds = games
    .map((g) => g.matchId)
    .filter((id): id is number => typeof id === "number" && id > 0);
  if (linkedIds.length === 0) {
    return { ok: false, code: "no_vod_sources" };
  }

  const demoRows = await tx
    .select({ id: matches.id, demoR2Key: matches.demoR2Key })
    .from(matches)
    .where(inArray(matches.id, linkedIds));
  const demoIdSet = new Set(
    demoRows.filter((d) => Boolean(d.demoR2Key)).map((d) => d.id),
  );
  const sourceMatchIds = linkedIds.filter((id) => demoIdSet.has(id));
  if (sourceMatchIds.length === 0) {
    return { ok: false, code: "no_vod_sources" };
  }

  const [compActiveRows, globalActiveRows] = await Promise.all([
    tx
      .select({ total: count() })
      .from(cupVods)
      .where(
        and(
          eq(cupVods.competitionId, compId),
          inArray(cupVods.status, ["queued", "rendering"]),
        ),
      ),
    tx
      .select({ total: count() })
      .from(cupVods)
      .where(inArray(cupVods.status, ["queued", "rendering"])),
  ]);

  if (Number(compActiveRows[0]?.total ?? 0) >= 1) {
    return { ok: false, code: "vod_comp_cap" };
  }
  if (Number(globalActiveRows[0]?.total ?? 0) >= 2) {
    return { ok: false, code: "vod_global_cap" };
  }

  if (input.presetId !== null) {
    const presetRows = await tx
      .select({ id: clipRenderPresets.id })
      .from(clipRenderPresets)
      .where(
        and(
          eq(clipRenderPresets.id, input.presetId),
          eq(clipRenderPresets.isActive, true),
        ),
      )
      .limit(1);
    if (presetRows.length === 0) {
      return { ok: false, code: "invalid_input", detail: "Selected preset is unavailable." };
    }
  }

  const povSteamId =
    input.povMode === "player1"
      ? match.player1SteamId
      : input.povMode === "player2"
        ? match.player2SteamId
        : null;

  const inserted = await tx
    .insert(cupVods)
    .values({
      competitionId: compId,
      cupMatchId: match.id,
      requestedBySteamId: actorSteamId,
      povMode: input.povMode,
      povSteamId,
      tier: input.tier,
      codec: input.codec,
      presetId: input.presetId,
      includeTitleCards: input.includeTitleCards,
      sourceMatchIds,
      status: "queued",
      progressPct: 0,
      stageText: "queued",
      createdAt: new Date(),
    })
    .returning({ id: cupVods.id });

  return { ok: true, data: { vodId: inserted[0]!.id } };
}

export async function cancelCupVodRenderOp(
  tx: ManageDb,
  compId: number,
  vodId: number,
): Promise<OpResult> {
  const updated = await tx
    .update(cupVods)
    .set({
      status: "cancelled",
      stageText: "cancelled_by_organizer",
      completedAt: new Date(),
    })
    .where(
      and(
        eq(cupVods.id, vodId),
        eq(cupVods.competitionId, compId),
        inArray(cupVods.status, ["queued", "rendering"]),
      ),
    )
    .returning({ id: cupVods.id });

  if (updated.length === 0) {
    return { ok: false, code: "vod_not_found" };
  }
  return { ok: true };
}
