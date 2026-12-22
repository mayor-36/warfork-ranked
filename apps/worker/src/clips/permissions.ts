import { createHash } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { clipPermissions, type Database } from "@warfork-ranked/db";

export interface ClipPermissionsSnapshot {
  version: string;
  generatedAt: string;
  allowedSteamIds: string[];
}

/**
 * Computes a deterministic 16-hex-char SHA-256 ETag/version over sorted
 * allowed SteamID64s (excluding `generatedAt`).
 */
export function computeClipPermissionsVersion(
  allowedSteamIds: readonly string[],
): string {
  const canonical = JSON.stringify([...allowedSteamIds].sort());
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

/**
 * Queries all SteamID64s granted `can_ingame_clip = true` for
 * `GET /api/internal/clips/permissions`.
 */
export async function getClipPermissionsSnapshot(
  db: Database,
): Promise<ClipPermissionsSnapshot> {
  const rows = await db
    .select({
      steamId: clipPermissions.steamId,
    })
    .from(clipPermissions)
    .where(eq(clipPermissions.canIngameClip, true))
    .orderBy(asc(clipPermissions.steamId));

  const allowedSteamIds = rows.map((r) => r.steamId);
  const version = computeClipPermissionsVersion(allowedSteamIds);

  return {
    version,
    generatedAt: new Date().toISOString(),
    allowedSteamIds,
  };
}
