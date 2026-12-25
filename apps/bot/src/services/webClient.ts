export interface WebLeaderboardEntry {
  rank: number | null;
  steamId: string;
  latestName: string;
  latestNameRaw: string;
  countryCode: string | null;
  region: string;
  map: string;
  displayRating: number;
  peakDisplayRating: number;
  mu: number;
  sigma: number;
  ordinal: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
  isProvisional: boolean;
  lastMatchAt: string;
}

export interface WebLeaderboardResponse {
  items: WebLeaderboardEntry[];
  total: number;
  gametype: string;
  seasonId: string;
  region: string;
  map: string;
  provisionalThreshold: number;
  q: string;
  limit: number;
  offset: number;
}

export interface WebPlayerRegionalRating {
  region: string;
  gametype: string;
  seasonId: string;
  mu: number;
  sigma: number;
  ordinal: number;
  displayRating: number;
  peakDisplayRating: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
  isProvisional: boolean;
  lastMatchAt: string;
}

export interface WebPlayerMapRating extends WebPlayerRegionalRating {
  mapName: string;
}

export interface WebPlayerMapStat {
  mapName: string;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
  isRegistered: boolean;
  rating: WebPlayerMapRating | null;
}

export interface WebPlayerWeaponAggregate {
  key: string;
  shortLabel: string;
  name: string;
  shots: number;
  hits: number;
  damage: number;
  accuracy: number;
}

export interface WebPlayerProfileResponse {
  player: {
    steamId: string;
    latestName: string;
    latestNameRaw: string;
    countryCode: string | null;
    twitchHandle: string | null;
    twitchUrl: string | null;
    youtubeUrl: string | null;
    defaultRegion: string | null;
    firstSeenAt: string;
    lastSeenAt: string;
  };
  isBanned: boolean;
  banExpiresAt: string | null;
  activeRegion: string;
  activeMap: string;
  provisionalThreshold: number;
  activeRating: WebPlayerRegionalRating | null;
  regionalRatings: WebPlayerRegionalRating[];
  mapRatings: WebPlayerMapRating[];
  mapStats: WebPlayerMapStat[];
  weaponStats: WebPlayerWeaponAggregate[];
  achievements: {
    unlockedCount: number;
    totalCount: number;
    featuredAchievementId?: string | null;
    title?: string | null;
  };
  matches: {
    items: Array<{
      matchId: number;
      region: string;
      mapName: string;
      endedAt: string;
      durationSeconds: number;
      overtimeSeconds: number;
      forfeit: boolean;
      isRanked: boolean;
      unrankedReason: string | null;
      demoR2Key: string | null;
      outcome: "win" | "loss" | "draw";
      playerScore: number;
      opponentScore: number | null;
      opponent: {
        steamId: string | null;
        nameClean: string;
        nameRaw: string;
        isBot: boolean;
        profileHidden: boolean;
      } | null;
      ratingDelta: {
        region: string;
        displayBefore: number;
        displayAfter: number;
        displayDelta: number;
      } | null;
    }>;
    total: number;
    limit: number;
    offset: number;
  };
}

export interface WebMatchParticipant {
  id: number;
  steamId: string | null;
  teamIndex: number;
  nameClean: string;
  nameRaw: string;
  isBot: boolean;
  profileHidden: boolean;
  score: number;
  frags: number;
  deaths: number;
  suicides: number;
  ratingDelta: {
    region: string;
    displayBefore: number;
    displayAfter: number;
    displayDelta: number;
  } | null;
}

export interface WebMatchListItem {
  id: number;
  matchUuid: string;
  region: string;
  gametype: string;
  gametypeVariant: string;
  mapName: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  overtimeSeconds: number;
  forfeit: boolean;
  winnerTeam: number | null;
  isRanked: boolean;
  unrankedReason: string | null;
  demoFilename: string | null;
  demoR2Key: string | null;
  demoSizeBytes: number | null;
  demoUrl: string | null;
  server: {
    id: number;
    slug: string;
    name: string;
    region: string;
  };
  participants: WebMatchParticipant[];
}

export interface WebMatchesResponse {
  items: WebMatchListItem[];
  total: number;
  gametype: string;
  region: string;
  map: string;
  player: string;
  rankedOnly: boolean;
  limit: number;
  offset: number;
}

export interface WebLiveServerPlayer {
  nameRaw: string;
  nameClean: string;
  score: number;
  ping: number;
  team?: number;
  steamId: string | null;
}

export interface WebLiveServer {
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
    players: WebLiveServerPlayer[];
    polledAt: string;
  } | null;
}

export interface WebServersResponse {
  servers: WebLiveServer[];
}

export type WebApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string };

export interface WebApiClient {
  getLeaderboard(params?: {
    region?: string;
    map?: string;
    q?: string;
    limit?: number;
    offset?: number;
  }): Promise<WebApiResult<WebLeaderboardResponse>>;
  getPlayerProfile(
    steamId: string,
    params?: {
      region?: string;
      map?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<WebApiResult<WebPlayerProfileResponse>>;
  getMatches(params?: {
    region?: string;
    map?: string;
    player?: string;
    rankedOnly?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<WebApiResult<WebMatchesResponse>>;
  getServers(): Promise<WebApiResult<WebServersResponse>>;
}

export interface WebApiClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 8_000;

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined || val === "") {
      continue;
    }
    search.set(key, String(val));
  }
  const qs = search.toString();
  return qs.length > 0 ? `?${qs}` : "";
}

export function createWebApiClient(options: WebApiClientOptions): WebApiClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  async function getJson<T>(path: string): Promise<WebApiResult<T>> {
    try {
      const response = await fetchFn(`${baseUrl}${path}`, {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;

      if (!response.ok) {
        const errMsg =
          typeof body?.message === "string"
            ? body.message
            : typeof body?.error === "string"
              ? body.error
              : `Web API returned HTTP ${response.status}.`;
        return { ok: false, status: response.status, error: errMsg };
      }

      if (!body || typeof body !== "object") {
        return {
          ok: false,
          status: response.status,
          error: "Invalid JSON response from Web API.",
        };
      }

      return { ok: true, data: body as T };
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Unknown network error";
      return {
        ok: false,
        status: 0,
        error: `Failed to reach Warfork Ranked Web API: ${message}`,
      };
    }
  }

  return {
    getLeaderboard: (params = {}) =>
      getJson<WebLeaderboardResponse>(
        `/api/v1/leaderboard${buildQuery({
          gametype: "duel",
          region: params.region,
          map: params.map,
          q: params.q,
          limit: params.limit,
          offset: params.offset,
        })}`,
      ),

    getPlayerProfile: (steamId, params = {}) =>
      getJson<WebPlayerProfileResponse>(
        `/api/v1/players/${encodeURIComponent(steamId)}${buildQuery({
          region: params.region,
          map: params.map,
          limit: params.limit,
          offset: params.offset,
        })}`,
      ),

    getMatches: (params = {}) =>
      getJson<WebMatchesResponse>(
        `/api/v1/matches${buildQuery({
          gametype: "duel",
          region: params.region,
          map: params.map,
          player: params.player,
          rankedOnly: params.rankedOnly,
          limit: params.limit,
          offset: params.offset,
        })}`,
      ),

    getServers: () => getJson<WebServersResponse>("/api/v1/servers"),
  };
}
