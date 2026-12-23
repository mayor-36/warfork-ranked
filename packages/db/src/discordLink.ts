import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  DISCORD_SNOWFLAKE_REGEX,
  hashDiscordLinkCode,
  normalizeDiscordLinkCode,
} from "@warfork-ranked/shared";
import type { Database } from "./client.js";
import { discordLinks, discordLinkTokens, playerBans } from "./schema.js";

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

  return db.transaction(async (tx) => {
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
}

/**
 * Unlinks a Discord account by its Discord snowflake ID (Phase 4 `/unlink`).
 * Returns the unlinked `steamId` if a binding existed, or `null` otherwise.
 */
export async function unlinkDiscordAccountByDiscordId(
  db: Database,
  discordUserId: string,
): Promise<string | null> {
  const trimmed = discordUserId.trim();
  if (!DISCORD_SNOWFLAKE_REGEX.test(trimmed)) {
    return null;
  }
  const deleted = await db
    .delete(discordLinks)
    .where(eq(discordLinks.discordUserId, trimmed))
    .returning({ steamId: discordLinks.steamId });
  return deleted[0]?.steamId ?? null;
}
