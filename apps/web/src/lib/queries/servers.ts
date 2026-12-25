import { asc, eq, inArray, or, sql } from "drizzle-orm";
import { normalizeMapSlug, stripWarforkColors } from "@warfork-ranked/shared";
import {
  liveServerSnapshots,
  maps,
  playerAliases,
  players,
  servers,
  type Database,
  type LiveServerPlayer,
} from "@warfork-ranked/db";
import type { WebEnv } from "../env.js";
import { resolveMapImageUrl } from "../mapImages.js";
import { TtlCache } from "../ttlCache.js";
import { loadPublicModerationContext } from "./moderation.js";

const SERVERS_CACHE_TTL_MS = 15_000;
const activeServersCache = new TtlCache<LiveServerView[]>({
  ttlMs: SERVERS_CACHE_TTL_MS,
  maxEntries: 4,
});

export function clearServersCache(): void {
  activeServersCache.clear();
}

export interface LiveServerPlayerView extends LiveServerPlayer {
  steamId: string | null;
}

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
    players: LiveServerPlayerView[];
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

export const SPECTATOR_SCORE = -9999;

export function isLiveServerSpectator(
  player: Pick<LiveServerPlayer, "score" | "team">,
): boolean {
  return player.score === SPECTATOR_SCORE || player.team === 0;
}

function getPlayerSortName(
  player: Pick<LiveServerPlayer, "nameRaw" | "nameClean">,
): string {
  const cleaned = stripWarforkColors(player.nameRaw).trim();
  return cleaned.length > 0 ? cleaned : player.nameClean.trim();
}

export function sortLiveServerPlayers<T extends LiveServerPlayer>(
  playersList: readonly T[],
): T[] {
  return [...playersList].sort((a, b) => {
    const aSpec = isLiveServerSpectator(a);
    const bSpec = isLiveServerSpectator(b);
    if (aSpec !== bSpec) {
      return aSpec ? 1 : -1;
    }
    if (!aSpec && a.score !== b.score) {
      return b.score - a.score;
    }
    return getPlayerSortName(a).localeCompare(
      getPlayerSortName(b),
      undefined,
      { numeric: true, sensitivity: "base" },
    );
  });
}

export interface LivePlayerLookupRow {
  steamId: string;
  latestName: string;
  latestNameRaw: string;
}

export interface LivePlayerAliasLookupRow {
  steamId: string;
  name: string;
  nameRaw: string;
}

export interface LivePlayerLookup {
  latestRawMap: Map<string, Set<string>>;
  latestCleanMap: Map<string, Set<string>>;
  aliasRawMap: Map<string, Set<string>>;
  aliasCleanMap: Map<string, Set<string>>;
}

function addLookupEntry(
  map: Map<string, Set<string>>,
  key: string,
  steamId: string,
): void {
  if (!key) {
    return;
  }
  const existing = map.get(key);
  if (existing) {
    existing.add(steamId);
  } else {
    map.set(key, new Set([steamId]));
  }
}

function getUniqueMatch(
  map: Map<string, Set<string>>,
  key: string,
): string | null {
  if (!key) {
    return null;
  }
  const matches = map.get(key);
  if (!matches || matches.size !== 1) {
    return null;
  }
  return matches.values().next().value ?? null;
}

export function buildLivePlayerLookup(
  playerRows: readonly LivePlayerLookupRow[],
  aliasRows: readonly LivePlayerAliasLookupRow[],
): LivePlayerLookup {
  const latestRawMap = new Map<string, Set<string>>();
  const latestCleanMap = new Map<string, Set<string>>();
  const aliasRawMap = new Map<string, Set<string>>();
  const aliasCleanMap = new Map<string, Set<string>>();

  for (const row of playerRows) {
    addLookupEntry(latestRawMap, row.latestNameRaw.trim(), row.steamId);
    addLookupEntry(
      latestCleanMap,
      row.latestName.trim().toLowerCase(),
      row.steamId,
    );
  }

  for (const row of aliasRows) {
    addLookupEntry(aliasRawMap, row.nameRaw.trim(), row.steamId);
    addLookupEntry(aliasCleanMap, row.name.trim().toLowerCase(), row.steamId);
  }

  return { latestRawMap, latestCleanMap, aliasRawMap, aliasCleanMap };
}

export function resolveLivePlayerSteamId(
  player: Pick<LiveServerPlayer, "nameRaw" | "nameClean">,
  lookup: LivePlayerLookup,
): string | null {
  const rawKey = player.nameRaw.trim();
  const cleanKey = getPlayerSortName(player).toLowerCase();

  return (
    getUniqueMatch(lookup.latestRawMap, rawKey) ??
    getUniqueMatch(lookup.latestCleanMap, cleanKey) ??
    getUniqueMatch(lookup.aliasRawMap, rawKey) ??
    getUniqueMatch(lookup.aliasCleanMap, cleanKey)
  );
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

async function fetchLivePlayerLookup(
  db: Database,
  allPlayers: readonly LiveServerPlayer[],
): Promise<LivePlayerLookup> {
  const rawSet = new Set<string>();
  const cleanSet = new Set<string>();

  for (const p of allPlayers) {
    const rawKey = p.nameRaw.trim();
    if (rawKey.length > 0) {
      rawSet.add(rawKey);
    }
    const cleanKey = getPlayerSortName(p).toLowerCase();
    if (cleanKey.length > 0) {
      cleanSet.add(cleanKey);
    }
  }

  const rawNames = Array.from(rawSet);
  const cleanNames = Array.from(cleanSet);

  if (rawNames.length === 0 && cleanNames.length === 0) {
    return buildLivePlayerLookup([], []);
  }

  const playerConds = [];
  if (rawNames.length > 0) {
    playerConds.push(inArray(players.latestNameRaw, rawNames));
  }
  if (cleanNames.length > 0) {
    playerConds.push(
      inArray(sql`lower(btrim(${players.latestName}))`, cleanNames),
    );
  }

  const aliasConds = [];
  if (rawNames.length > 0) {
    aliasConds.push(inArray(playerAliases.nameRaw, rawNames));
  }
  if (cleanNames.length > 0) {
    aliasConds.push(
      inArray(sql`lower(btrim(${playerAliases.name}))`, cleanNames),
    );
  }

  const [playerRows, aliasRows] = await Promise.all([
    db
      .select({
        steamId: players.steamId,
        latestName: players.latestName,
        latestNameRaw: players.latestNameRaw,
      })
      .from(players)
      .where(playerConds.length === 1 ? playerConds[0] : or(...playerConds)),
    db
      .select({
        steamId: playerAliases.steamId,
        name: playerAliases.name,
        nameRaw: playerAliases.nameRaw,
      })
      .from(playerAliases)
      .where(aliasConds.length === 1 ? aliasConds[0] : or(...aliasConds)),
  ]);

  return buildLivePlayerLookup(playerRows, aliasRows);
}

export async function getActiveServersWithSnapshots(
  db: Database,
): Promise<LiveServerView[]> {
  const cached = activeServersCache.get("active");
  if (cached) {
    return cached;
  }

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

  const allSnapshotPlayers: LiveServerPlayer[] = [];
  for (const row of rows) {
    if (Array.isArray(row.playersJson)) {
      allSnapshotPlayers.push(...row.playersJson);
    }
  }

  const playerLookup = await fetchLivePlayerLookup(db, allSnapshotPlayers);
  const resolvedSteamIds = allSnapshotPlayers
    .map((p) => resolveLivePlayerSteamId(p, playerLookup))
    .filter((id): id is string => id !== null);
  const modCtx = await loadPublicModerationContext(db, resolvedSteamIds);

  const result = sortLiveServers(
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
              players: sortLiveServerPlayers(
                (Array.isArray(row.playersJson) ? row.playersJson : []).map(
                  (p) => {
                    const matchedSteamId = resolveLivePlayerSteamId(
                      p,
                      playerLookup,
                    );
                    const resolvedName = modCtx.resolveName(
                      matchedSteamId,
                      p.nameRaw,
                      p.nameClean,
                    );
                    // UDP getstatus packets only contain nicknames (no verified SteamID64),
                    // so never emit a spoofable name-matched steamId in the live roster.
                    return {
                      ...p,
                      nameRaw: resolvedName.nameRaw,
                      nameClean: resolvedName.nameClean,
                      steamId: null,
                    };
                  },
                ),
              ),
              polledAt: row.polledAt,
            }
          : null,
    })),
  );
  activeServersCache.set("active", result);
  return result;
}
