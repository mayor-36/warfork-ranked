import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  moderationEvents,
  playerBans,
  playerModeration,
  slurAllowlist,
  slurRules,
  type Database,
} from "@warfork-ranked/db";
import {
  resolvePublicPlayerName,
  type InternalModerationEvent,
  type PlayerModerationOverride,
  type SlurMatchMode,
  type SlurRuleLike,
} from "@warfork-ranked/shared";
import type { UnlockedMatchAchievement } from "./achievements.js";
import type { PlayerMatchRatingDelta } from "./ranks.js";

export interface ModerationSnapshotBan {
  steamId: string;
  expiresAt: number | null;
}

export interface ModerationSnapshotSlurRule {
  id: number;
  normalizedTerm: string;
  matchMode: SlurMatchMode;
}

export interface ModerationSnapshot {
  version: string;
  generatedAt: string;
  bans: ModerationSnapshotBan[];
  slurRules: ModerationSnapshotSlurRule[];
  allowlist: string[];
}

/**
 * Computes a deterministic 16-hex-char SHA-256 ETag/version over canonicalized
 * moderation snapshot data (excluding `generatedAt`).
 */
export function computeModerationSnapshotVersion(payload: {
  bans: readonly ModerationSnapshotBan[];
  slurRules: readonly ModerationSnapshotSlurRule[];
  allowlist: readonly string[];
}): string {
  const canonical = JSON.stringify({
    bans: [...payload.bans].sort((a, b) => a.steamId.localeCompare(b.steamId)),
    slurRules: [...payload.slurRules].sort((a, b) => a.id - b.id),
    allowlist: [...payload.allowlist].sort(),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

/**
 * Queries active bans, active slur rules, and allowlist terms from PostgreSQL
 * for `GET /api/internal/moderation`. Never includes private ban reasons,
 * admin notes, or inactive rules.
 */
export async function getModerationSnapshot(
  db: Database,
): Promise<ModerationSnapshot> {
  const [banRows, ruleRows, allowRows] = await Promise.all([
    db
      .select({
        steamId: playerBans.steamId,
        expiresAt: playerBans.expiresAt,
      })
      .from(playerBans)
      .where(
        and(
          isNull(playerBans.revokedAt),
          or(
            isNull(playerBans.expiresAt),
            sql`${playerBans.expiresAt} > NOW()`,
          ),
        ),
      )
      .orderBy(asc(playerBans.steamId)),
    db
      .select({
        id: slurRules.id,
        normalizedTerm: slurRules.normalizedTerm,
        matchMode: slurRules.matchMode,
      })
      .from(slurRules)
      .where(eq(slurRules.isActive, true))
      .orderBy(asc(slurRules.id)),
    db
      .select({
        normalizedTerm: slurAllowlist.normalizedTerm,
      })
      .from(slurAllowlist)
      .orderBy(asc(slurAllowlist.normalizedTerm)),
  ]);

  const bans: ModerationSnapshotBan[] = banRows.map((b) => ({
    steamId: b.steamId,
    expiresAt: b.expiresAt ? Math.floor(b.expiresAt.getTime() / 1000) : null,
  }));

  const normalizedRules: ModerationSnapshotSlurRule[] = ruleRows.map((r) => ({
    id: r.id,
    normalizedTerm: r.normalizedTerm,
    matchMode: r.matchMode === "word" ? "word" : "substring",
  }));

  const allowlist = allowRows.map((a) => a.normalizedTerm);
  const version = computeModerationSnapshotVersion({
    bans,
    slurRules: normalizedRules,
    allowlist,
  });

  return {
    version,
    generatedAt: new Date().toISOString(),
    bans,
    slurRules: normalizedRules,
    allowlist,
  };
}

function parseOccurredAt(raw: string | number): Date {
  if (typeof raw === "number") {
    return new Date(raw * 1000);
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : new Date();
}

/**
 * Inserts validated moderation kick events reported by an authenticated
 * game-node sidecar, scoped strictly to `serverId`.
 */
export async function recordModerationEvents(
  db: Database,
  serverId: number,
  events: readonly InternalModerationEvent[],
): Promise<number> {
  if (events.length === 0) {
    return 0;
  }

  const candidateRuleIds = [
    ...new Set(
      events
        .map((e) => e.matchedRuleId)
        .filter((id): id is number => typeof id === "number" && id > 0),
    ),
  ];

  const existingRuleIds =
    candidateRuleIds.length > 0
      ? new Set(
          (
            await db
              .select({ id: slurRules.id })
              .from(slurRules)
              .where(inArray(slurRules.id, candidateRuleIds))
          ).map((r) => r.id),
        )
      : new Set<number>();

  await db.insert(moderationEvents).values(
    events.map((ev) => ({
      serverId,
      eventType: ev.eventType,
      steamId: ev.steamId,
      playerNameRaw: ev.playerNameRaw,
      playerNameClean: ev.playerNameClean,
      channel: ev.channel,
      offendingText: ev.offendingText,
      matchedRuleId:
        ev.matchedRuleId !== null && existingRuleIds.has(ev.matchedRuleId)
          ? ev.matchedRuleId
          : null,
      matchedTerm: ev.matchedTerm,
      occurredAt: parseOccurredAt(ev.occurredAt),
    })),
  );

  return events.length;
}

/**
 * Applies manual name obscuring and automatic slur redaction to match-ingest
 * response names so `match_result.dat` never broadcasts obscured/slur names
 * in-game while keeping raw names untouched in PostgreSQL.
 */
export async function redactMatchIngestNames(
  db: Database,
  players: readonly PlayerMatchRatingDelta[],
  achievements: readonly UnlockedMatchAchievement[],
): Promise<{
  players: PlayerMatchRatingDelta[];
  achievements: UnlockedMatchAchievement[];
}> {
  if (players.length === 0 && achievements.length === 0) {
    return { players: [], achievements: [] };
  }

  const steamIds = [
    ...new Set([
      ...players.map((p) => p.steamId),
      ...achievements.map((a) => a.steamId),
    ]),
  ];

  const [ruleRows, allowRows, modRows] = await Promise.all([
    db
      .select({
        id: slurRules.id,
        normalizedTerm: slurRules.normalizedTerm,
        matchMode: slurRules.matchMode,
      })
      .from(slurRules)
      .where(eq(slurRules.isActive, true)),
    db
      .select({ normalizedTerm: slurAllowlist.normalizedTerm })
      .from(slurAllowlist),
    steamIds.length > 0
      ? db
          .select({
            steamId: playerModeration.steamId,
            obscureName: playerModeration.obscureName,
            displayNameOverride: playerModeration.displayNameOverride,
          })
          .from(playerModeration)
          .where(inArray(playerModeration.steamId, steamIds))
      : Promise.resolve([]),
  ]);

  const rules: SlurRuleLike[] = ruleRows.map((r) => ({
    id: r.id,
    normalizedTerm: r.normalizedTerm,
    matchMode: r.matchMode === "word" ? "word" : "substring",
  }));
  const allowlist = allowRows.map((a) => a.normalizedTerm);
  const modBySteam = new Map<string, PlayerModerationOverride>(
    modRows.map((m) => [
      m.steamId,
      {
        obscureName: m.obscureName,
        displayNameOverride: m.displayNameOverride,
      },
    ]),
  );

  const redactedPlayers = players.map((p) => {
    const resolved = resolvePublicPlayerName({
      rawName: p.rawName,
      cleanName: p.cleanName,
      moderation: modBySteam.get(p.steamId) ?? null,
      slurRules: rules,
      slurAllowlist: allowlist,
    });
    return {
      ...p,
      rawName: resolved.nameRaw,
      cleanName: resolved.nameClean,
    };
  });

  const redactedAchievements = achievements.map((a) => {
    const resolved = resolvePublicPlayerName({
      rawName: a.rawName,
      cleanName: a.cleanName,
      moderation: modBySteam.get(a.steamId) ?? null,
      slurRules: rules,
      slurAllowlist: allowlist,
    });
    return {
      ...a,
      rawName: resolved.nameRaw,
      cleanName: resolved.nameClean,
    };
  });

  return {
    players: redactedPlayers,
    achievements: redactedAchievements,
  };
}
