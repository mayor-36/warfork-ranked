import { asc, eq, sql } from "drizzle-orm";
import { normalizeMapSlug, stripWarforkColors } from "@warfork-ranked/shared";
import {
  liveServerSnapshots,
  maps,
  servers,
  type Database,
  type LiveServerPlayer,
} from "@warfork-ranked/db";
import type { WebEnv } from "../env.js";
import { resolveMapImageUrl } from "../mapImages.js";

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
    mapImageUrl: string | null;
    playerCount: number;
    maxPlayers: number;
    players: LiveServerPlayer[];
    polledAt: Date;
  } | null;
}

export function resolveServerMapImageUrl(
  mapName: string | null | undefined,
  thumbnailR2Key?: string | null,
  env?: WebEnv,
): string | null {
  const slug = normalizeMapSlug(mapName);
  if (!slug) {
    return null;
  }
  return resolveMapImageUrl(slug, thumbnailR2Key, env);
}

function isServerPopulated(server: LiveServerView): boolean {
  const snap = server.snapshot;
  if (!snap || !snap.isOnline) {
    return false;
  }
  return snap.playerCount > 0 || snap.players.length > 0;
}

function getServerSortName(server: LiveServerView): string {
  const raw = server.snapshot?.hostnameRaw?.trim() || server.name;
  return stripWarforkColors(raw).trim();
}

export function sortLiveServers(
  serversList: readonly LiveServerView[],
): LiveServerView[] {
  return [...serversList].sort((a, b) => {
    const popDiff = Number(isServerPopulated(b)) - Number(isServerPopulated(a));
    if (popDiff !== 0) {
      return popDiff;
    }
    const nameDiff = getServerSortName(a).localeCompare(
      getServerSortName(b),
      undefined,
      { numeric: true, sensitivity: "base" },
    );
    if (nameDiff !== 0) {
      return nameDiff;
    }
    return a.slug.localeCompare(b.slug) || a.id - b.id;
  });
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
      mapThumbnailR2Key: maps.thumbnailR2Key,
      playerCount: liveServerSnapshots.playerCount,
      maxPlayers: liveServerSnapshots.maxPlayers,
      playersJson: liveServerSnapshots.playersJson,
      polledAt: liveServerSnapshots.polledAt,
    })
    .from(servers)
    .leftJoin(liveServerSnapshots, eq(servers.id, liveServerSnapshots.serverId))
    .leftJoin(
      maps,
      eq(maps.slug, sql`lower(btrim(${liveServerSnapshots.mapName}))`),
    )
    .where(eq(servers.isActive, true))
    .orderBy(asc(servers.id));

  return sortLiveServers(
    rows.map((row) => ({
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
              mapImageUrl: resolveServerMapImageUrl(
                row.mapName,
                row.mapThumbnailR2Key,
              ),
              playerCount: row.playerCount ?? 0,
              maxPlayers: row.maxPlayers ?? 0,
              players: Array.isArray(row.playersJson) ? row.playersJson : [],
              polledAt: row.polledAt,
            }
          : null,
    })),
  );
}
