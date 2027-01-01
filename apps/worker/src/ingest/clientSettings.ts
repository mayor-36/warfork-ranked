import {
  computeFingerprintHash,
  extractDiscordIdCvar,
  normalizeClientCvars,
  type ClientSettingsSnapshot,
} from "@warfork-ranked/shared";
import { playerClientSettings, type Database } from "@warfork-ranked/db";

function parseCollectedAt(raw: string | number): Date {
  if (typeof raw === "number") {
    return new Date(raw * 1000);
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : new Date();
}

/**
 * Inserts validated client cvar snapshots reported by an authenticated
 * game-node sidecar into `player_client_settings`, scoped strictly to `serverId`.
 */
export async function recordClientSettingsSnapshots(
  db: Database,
  serverId: number,
  snapshots: readonly ClientSettingsSnapshot[],
): Promise<number> {
  if (snapshots.length === 0) {
    return 0;
  }

  await db.insert(playerClientSettings).values(
    snapshots.map((snap) => {
      const normalizedCvars = normalizeClientCvars(snap.cvars);
      return {
        serverId,
        steamId: snap.steamId,
        playerNameRaw: snap.playerNameRaw,
        playerNameClean: snap.playerNameClean,
        discordIdCvar: extractDiscordIdCvar(normalizedCvars),
        cvarsJson: normalizedCvars,
        fingerprintHash: computeFingerprintHash(normalizedCvars),
        collectedAt: parseCollectedAt(snap.collectedAt),
      };
    }),
  );

  return snapshots.length;
}
