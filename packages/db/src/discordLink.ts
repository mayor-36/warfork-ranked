import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import {
  DISCORD_SNOWFLAKE_REGEX,
  hashDiscordLinkCode,
  normalizeDiscordLinkCode,
} from "@warfork-ranked/shared";
import type { Database } from "./client.js";
import { discordLinks, discordLinkTokens, playerBans } from "./schema.js";

export const DEFAULT_DISCORD_LINK_TOKEN_RETENTION_MS = 24 * 60 * 60 * 1000;
export const PICKUP_QUEUE_CHANGED_NOTIFY_CHANNEL =
  "warfork_pickup_queue_changed";

export interface ScopedDiscordUnlinkResult {
  status: "unlinked" | "not_linked" | "in_active_pickup";
  activePickupId: number | null;
  discordUserId: string | null;
  discordUsername: string | null;
  removedQueueCount: number;
  affectedScopes: string[];
}

function extractPgError(err: unknown): { code?: string; constraint?: string } {
  if (!err || typeof err !== "object") {
    return {};
  }
  const rec = err as {
    code?: unknown;
    constraint?: unknown;
    cause?: { code?: unknown; constraint?: unknown };
  };
  const code =
    typeof rec.code === "string"
      ? rec.code
      : typeof rec.cause?.code === "string"
        ? rec.cause.code
        : undefined;
  const constraint =
    typeof rec.constraint === "string"
      ? rec.constraint
      : typeof rec.cause?.constraint === "string"
        ? rec.cause.constraint
        : undefined;
  return { code, constraint };
}

export type RedeemDiscordLinkTokenFailureReason =
  | "invalid_discord_id"
  | "invalid_code"
  | "not_found"
  | "already_used"
  | "expired"
  | "banned"
  | "steam_already_linked"
  | "discord_already_linked";

export type RedeemDiscordLinkTokenResult =
  | {
      ok: true;
      steamId: string;
      discordUserId: string;
      discordUsername: string | null;
    }
  | {
      ok: false;
      reason: RedeemDiscordLinkTokenFailureReason;
    };

/**
 * Atomically redeems a short-lived single-use `WFR-XXXX-XXXX` verification code
 * on behalf of Phase 4's Discord bot, creating a strict 1:1 binding in `discord_links`.
 */
export async function redeemDiscordLinkToken(
  db: Database,
  params: {
    rawCode: string;
    discordUserId: string;
    discordUsername?: string | null;
    now?: Date;
  },
): Promise<RedeemDiscordLinkTokenResult> {
  const discordUserId = params.discordUserId.trim();
  if (!DISCORD_SNOWFLAKE_REGEX.test(discordUserId)) {
    return { ok: false, reason: "invalid_discord_id" };
  }

  const normalized = normalizeDiscordLinkCode(params.rawCode);
  if (!normalized) {
    return { ok: false, reason: "invalid_code" };
  }

  const tokenHash = hashDiscordLinkCode(normalized);
  const discordUsername =
    params.discordUsername && params.discordUsername.trim().length > 0
      ? params.discordUsername.trim().slice(0, 64)
      : null;
  const now = params.now ?? new Date();

  try {
    return await db.transaction(async (tx) => {
      const tokenRows = await tx
        .select({
          id: discordLinkTokens.id,
          steamId: discordLinkTokens.steamId,
          expiresAt: discordLinkTokens.expiresAt,
          consumedAt: discordLinkTokens.consumedAt,
        })
        .from(discordLinkTokens)
        .where(eq(discordLinkTokens.tokenHash, tokenHash))
        .for("update");

      const token = tokenRows[0];
      if (!token) {
        return { ok: false, reason: "not_found" as const };
      }
      if (token.consumedAt !== null) {
        return { ok: false, reason: "already_used" as const };
      }
      if (token.expiresAt.getTime() <= now.getTime()) {
        return { ok: false, reason: "expired" as const };
      }

      const activeBans = await tx
        .select({ id: playerBans.id })
        .from(playerBans)
        .where(
          and(
            eq(playerBans.steamId, token.steamId),
            isNull(playerBans.revokedAt),
            or(
              isNull(playerBans.expiresAt),
              sql`${playerBans.expiresAt} > ${now}`,
            ),
          ),
        )
        .limit(1);

      if (activeBans.length > 0) {
        return { ok: false, reason: "banned" as const };
      }

      const existingLinks = await tx
        .select({
          steamId: discordLinks.steamId,
          discordUserId: discordLinks.discordUserId,
        })
        .from(discordLinks)
        .where(
          or(
            eq(discordLinks.steamId, token.steamId),
            eq(discordLinks.discordUserId, discordUserId),
          ),
        )
        .for("update");

      for (const link of existingLinks) {
        if (link.steamId === token.steamId) {
          return { ok: false, reason: "steam_already_linked" as const };
        }
        if (link.discordUserId === discordUserId) {
          return { ok: false, reason: "discord_already_linked" as const };
        }
      }

      await tx
        .update(discordLinkTokens)
        .set({
          consumedAt: now,
          consumedByDiscordId: discordUserId,
        })
        .where(eq(discordLinkTokens.id, token.id));

      await tx.insert(discordLinks).values({
        steamId: token.steamId,
        discordUserId,
        discordUsername,
        linkedAt: now,
        updatedAt: now,
      });

      return {
        ok: true,
        steamId: token.steamId,
        discordUserId,
        discordUsername,
      };
    });
  } catch (err: unknown) {
    const pgErr = extractPgError(err);
    if (pgErr.code === "23505") {
      if (pgErr.constraint === "discord_links_pkey") {
        return { ok: false, reason: "steam_already_linked" };
      }
      if (pgErr.constraint === "discord_links_discord_user_id_unique") {
        return { ok: false, reason: "discord_already_linked" };
      }
      const existingDiscord = await db
        .select({ steamId: discordLinks.steamId })
        .from(discordLinks)
        .where(eq(discordLinks.discordUserId, discordUserId))
        .limit(1);
      return {
        ok: false,
        reason:
          existingDiscord.length > 0
            ? "discord_already_linked"
            : "steam_already_linked",
      };
    }
    throw err;
  }
}

function parseScopedUnlinkRow(
  rawRow: Record<string, unknown> | undefined,
): ScopedDiscordUnlinkResult {
  const statusRaw = String(rawRow?.status ?? "not_linked");
  const status: ScopedDiscordUnlinkResult["status"] =
    statusRaw === "unlinked" || statusRaw === "in_active_pickup"
      ? statusRaw
      : "not_linked";
  const activePickupRaw = rawRow?.active_pickup_id;
  const activePickupId =
    typeof activePickupRaw === "number" && Number.isInteger(activePickupRaw)
      ? activePickupRaw
      : typeof activePickupRaw === "string" && /^\d+$/.test(activePickupRaw)
        ? Number.parseInt(activePickupRaw, 10)
        : null;
  const discordUserId =
    typeof rawRow?.discord_user_id === "string" &&
    rawRow.discord_user_id.length > 0
      ? rawRow.discord_user_id
      : null;
  const discordUsername =
    typeof rawRow?.discord_username === "string" &&
    rawRow.discord_username.length > 0
      ? rawRow.discord_username
      : null;
  const removedQueueCount = Number(rawRow?.removed_queue_count ?? 0) || 0;
  const affectedScopes = Array.isArray(rawRow?.affected_scopes)
    ? rawRow.affected_scopes.filter(
        (s): s is string => typeof s === "string" && s.length > 0,
      )
    : [];

  return {
    status,
    activePickupId,
    discordUserId,
    discordUsername,
    removedQueueCount,
    affectedScopes,
  };
}

function extractRows(res: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(res)) {
    return res as Array<Record<string, unknown>>;
  }
  if (res && typeof res === "object" && "rows" in res) {
    const rows = (res as { rows?: unknown }).rows;
    if (Array.isArray(rows)) {
      return rows as Array<Record<string, unknown>>;
    }
  }
  return [];
}

/**
 * Unlinks the currently scoped player's Discord account (`warfork.steam_id` GUC)
 * via `SECURITY DEFINER` `player_unlink_own_discord()`, refusing during active
 * pickups, cleaning up `pickup_queue_entries`, and notifying the bot.
 */
export async function unlinkOwnDiscordAccount(
  tx: Pick<Database, "execute">,
): Promise<ScopedDiscordUnlinkResult> {
  const res = await tx.execute(sql`
    SELECT
      status,
      active_pickup_id,
      discord_user_id,
      discord_username,
      removed_queue_count,
      affected_scopes
    FROM public.player_unlink_own_discord()
  `);
  return parseScopedUnlinkRow(extractRows(res)[0]);
}

/**
 * Staff force-unlink via `SECURITY DEFINER` `admin_unlink_player_discord()`,
 * enforcing the same active-pickup check, queue cleanup, and bot notification.
 */
export async function adminUnlinkDiscordAccount(
  db: Pick<Database, "execute">,
  steamId: string,
): Promise<ScopedDiscordUnlinkResult> {
  const res = await db.execute(sql`
    SELECT
      status,
      active_pickup_id,
      discord_user_id,
      discord_username,
      removed_queue_count,
      affected_scopes
    FROM public.admin_unlink_player_discord(${steamId})
  `);
  return parseScopedUnlinkRow(extractRows(res)[0]);
}

/**
 * Deletes expired/consumed `discord_link_tokens` rows older than `retentionMs`
 * past their `expires_at` timestamp (uses `discord_link_tokens_expires_at_idx`).
 */
export async function sweepExpiredDiscordLinkTokens(
  db: Pick<Database, "delete">,
  options: { retentionMs?: number; now?: Date } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const retentionMs = Math.max(
    0,
    options.retentionMs ?? DEFAULT_DISCORD_LINK_TOKEN_RETENTION_MS,
  );
  const cutoff = new Date(now.getTime() - retentionMs);
  const deleted = await db
    .delete(discordLinkTokens)
    .where(lt(discordLinkTokens.expiresAt, cutoff))
    .returning({ id: discordLinkTokens.id });
  return deleted.length;
}

/**
 * Atomically unlinks a Discord account by its Discord snowflake ID (Phase 4 `/unlink`)
 * via `SECURITY DEFINER` `bot_unlink_discord_by_discord_id()`, enforcing the global
 * matchmaking advisory lock, active-pickup refusal, queue cleanup, unconsumed token
 * deletion, and `pg_notify`.
 */
export async function botUnlinkDiscordByDiscordId(
  db: Pick<Database, "execute">,
  discordUserId: string,
): Promise<ScopedDiscordUnlinkResult> {
  const trimmed = discordUserId.trim();
  if (!DISCORD_SNOWFLAKE_REGEX.test(trimmed)) {
    return {
      status: "not_linked",
      activePickupId: null,
      discordUserId: null,
      discordUsername: null,
      removedQueueCount: 0,
      affectedScopes: [],
    };
  }
  const res = await db.execute(sql`
    SELECT
      status,
      active_pickup_id,
      discord_user_id,
      discord_username,
      removed_queue_count,
      affected_scopes
    FROM public.bot_unlink_discord_by_discord_id(${trimmed})
  `);
  return parseScopedUnlinkRow(extractRows(res)[0]);
}

/**
 * Unlinks a Discord account by its Discord snowflake ID (Phase 4 `/unlink`).
 * Returns the unlinked `steamId` if a binding existed, or `null` otherwise.
 * Throws if the player is currently in an active pickup.
 */
export async function unlinkDiscordAccountByDiscordId(
  db: Database,
  discordUserId: string,
): Promise<string | null> {
  const trimmed = discordUserId.trim();
  if (!DISCORD_SNOWFLAKE_REGEX.test(trimmed)) {
    return null;
  }
  const existing = await db
    .select({ steamId: discordLinks.steamId })
    .from(discordLinks)
    .where(eq(discordLinks.discordUserId, trimmed))
    .limit(1);
  const result = await botUnlinkDiscordByDiscordId(db, trimmed);
  if (result.status === "in_active_pickup") {
    throw new Error(
      `Cannot unlink Discord account while in active pickup #${result.activePickupId ?? "unknown"}.`,
    );
  }
  if (result.status === "unlinked") {
    return existing[0]?.steamId ?? null;
  }
  return null;
}
