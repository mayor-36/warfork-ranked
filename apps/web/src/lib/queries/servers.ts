import { asc, eq } from "drizzle-orm";
import {
  liveServerSnapshots,
  servers,
  type Database,
  type LiveServerPlayer,
} from "@warfork-ranked/db";

export interface LiveServerView {
  id: number;
  slug: string;
  name: string;
  host: string;
  udpPort: number;
  region: string;
  connectAddress: string;
  snapshot: {
    isOnline: boolean;
    hostnameRaw: string | null;
    gametype: string | null;
    mapName: string | null;
    playerCount: number;
    maxPlayers: number;
    players: LiveServerPlayer[];
    polledAt: Date;
  } | null;
}

export async function getActiveServersWithSnapshots(
  db: Database,
): Promise<LiveServerView[]> {
  const rows = await db
    .select({
      id: servers.id,
      slug: servers.slug,
      name: servers.name,
      host: servers.host,
      udpPort: servers.udpPort,
      region: servers.region,
      snapshotServerId: liveServerSnapshots.serverId,
      isOnline: liveServerSnapshots.isOnline,
      hostnameRaw: liveServerSnapshots.hostnameRaw,
      gametype: liveServerSnapshots.gametype,
      mapName: liveServerSnapshots.mapName,
      playerCount: liveServerSnapshots.playerCount,
      maxPlayers: liveServerSnapshots.maxPlayers,
      playersJson: liveServerSnapshots.playersJson,
      polledAt: liveServerSnapshots.polledAt,
    })
    .from(servers)
    .leftJoin(liveServerSnapshots, eq(servers.id, liveServerSnapshots.serverId))
    .where(eq(servers.isActive, true))
    .orderBy(asc(servers.id));

  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    host: row.host,
    udpPort: row.udpPort,
    region: row.region,
    connectAddress: `${row.host}:${row.udpPort}`,
    snapshot:
      row.snapshotServerId !== null && row.polledAt !== null
        ? {
            isOnline: row.isOnline ?? false,
            hostnameRaw: row.hostnameRaw,
            gametype: row.gametype,
            mapName: row.mapName,
            playerCount: row.playerCount ?? 0,
            maxPlayers: row.maxPlayers ?? 0,
            players: Array.isArray(row.playersJson) ? row.playersJson : [],
            polledAt: row.polledAt,
          }
        : null,
  }));
}
