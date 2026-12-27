import type {
  BotInternalCeremonialDmProvisionInput,
  BotInternalCommunityProbe,
  BotInternalCompetitionProvisionInput,
  BotInternalProvision,
  BotInternalReroll,
  UnrankedPickupGametype,
} from "@warfork-ranked/shared";
import { defaultLogger, serializeError, type Logger } from "../logger.js";

export interface ProvisionedServerInfo {
  id: number;
  slug: string;
  name: string;
  host: string;
  udpPort: number;
  connectAddress: string;
}

export interface BotProvisionResponse {
  ok: boolean;
  server: ProvisionedServerInfo | null;
  mapSwitched: boolean;
  warning?: string;
}

export interface BotCupProvisionResponse extends BotProvisionResponse {
  poolSwitched: boolean;
  mapSlug: string | null;
}

export interface BotCeremonialDmProvisionResponse extends BotProvisionResponse {
  mapSlug: string | null;
}

export interface ProbedCommunityServerInfo {
  id: number;
  gametype: UnrankedPickupGametype;
  host: string;
  udpPort: number;
  connectAddress: string;
  locationLabel: string;
  password: string | null;
  isOnline: boolean;
  hostname: string | null;
  mapName: string | null;
  clients: number | null;
  maxPlayers: number | null;
  activePlayers: number | null;
  latencyMs: number | null;
}

export interface BotCommunityProbeResponse {
  ok: boolean;
  servers: ProbedCommunityServerInfo[];
  warning?: string;
}

export interface WorkerBotClient {
  provisionServer(payload: BotInternalProvision): Promise<BotProvisionResponse>;
  rerollServer(payload: BotInternalReroll): Promise<BotProvisionResponse>;
  provisionCupMatchServer(
    payload: BotInternalCompetitionProvisionInput,
  ): Promise<BotCupProvisionResponse>;
  provisionCeremonialDm?(
    payload: BotInternalCeremonialDmProvisionInput,
  ): Promise<BotCeremonialDmProvisionResponse>;
  probeCommunityServers?(
    payload: BotInternalCommunityProbe,
  ): Promise<BotCommunityProbeResponse>;
}

export interface WorkerBotClientOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  logger?: Logger;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const GENERIC_WORKER_UNAVAILABLE =
  "Server control service is temporarily unavailable.";

function normalizeResponse(raw: unknown): BotProvisionResponse {
  if (!raw || typeof raw !== "object") {
    return {
      ok: false,
      server: null,
      mapSwitched: false,
      warning: "Invalid response from worker server-control API.",
    };
  }
  const obj = raw as Record<string, unknown>;
  const serverRaw = obj.server;
  let server: ProvisionedServerInfo | null = null;
  if (serverRaw && typeof serverRaw === "object") {
    const s = serverRaw as Record<string, unknown>;
    if (
      typeof s.id === "number" &&
      typeof s.slug === "string" &&
      typeof s.name === "string" &&
      typeof s.host === "string" &&
      typeof s.udpPort === "number" &&
      typeof s.connectAddress === "string"
    ) {
      server = {
        id: s.id,
        slug: s.slug,
        name: s.name,
        host: s.host,
        udpPort: s.udpPort,
        connectAddress: s.connectAddress,
      };
    }
  }

  return {
    ok: obj.ok === true,
    server,
    mapSwitched: obj.mapSwitched === true,
    ...(typeof obj.warning === "string" && obj.warning.trim().length > 0
      ? { warning: obj.warning.trim() }
      : {}),
  };
}

function normalizeCupResponse(raw: unknown): BotCupProvisionResponse {
  const base = normalizeResponse(raw);
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    ...base,
    poolSwitched: obj.poolSwitched === true,
    mapSlug:
      typeof obj.mapSlug === "string" && obj.mapSlug.trim().length > 0
        ? obj.mapSlug.trim()
        : null,
  };
}

function normalizeCeremonialDmResponse(
  raw: unknown,
): BotCeremonialDmProvisionResponse {
  const base = normalizeResponse(raw);
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    ...base,
    mapSlug:
      typeof obj.mapSlug === "string" && obj.mapSlug.trim().length > 0
        ? obj.mapSlug.trim()
        : null,
  };
}

function normalizeCommunityProbeResponse(
  raw: unknown,
): BotCommunityProbeResponse {
  if (!raw || typeof raw !== "object") {
    return {
      ok: false,
      servers: [],
      warning: "Invalid response from worker community server probe API.",
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawServers = Array.isArray(obj.servers) ? obj.servers : [];
  const servers: ProbedCommunityServerInfo[] = [];
  for (const item of rawServers) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const s = item as Record<string, unknown>;
    if (
      typeof s.id === "number" &&
      (s.gametype === "unranked-duel" || s.gametype === "unranked-bomb") &&
      typeof s.host === "string" &&
      typeof s.udpPort === "number" &&
      typeof s.connectAddress === "string" &&
      typeof s.locationLabel === "string"
    ) {
      servers.push({
        id: s.id,
        gametype: s.gametype,
        host: s.host,
        udpPort: s.udpPort,
        connectAddress: s.connectAddress,
        locationLabel: s.locationLabel,
        password: typeof s.password === "string" ? s.password : null,
        isOnline: s.isOnline === true,
        hostname: typeof s.hostname === "string" ? s.hostname : null,
        mapName: typeof s.mapName === "string" ? s.mapName : null,
        clients: typeof s.clients === "number" ? s.clients : null,
        maxPlayers: typeof s.maxPlayers === "number" ? s.maxPlayers : null,
        activePlayers:
          typeof s.activePlayers === "number" ? s.activePlayers : null,
        latencyMs: typeof s.latencyMs === "number" ? s.latencyMs : null,
      });
    }
  }

  return {
    ok: obj.ok === true,
    servers,
    ...(typeof obj.warning === "string" && obj.warning.trim().length > 0
      ? { warning: obj.warning.trim() }
      : {}),
  };
}

export function createWorkerBotClient(
  options: WorkerBotClientOptions,
): WorkerBotClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const token = options.token?.trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const logger = options.logger ?? defaultLogger;

  async function postRawJson(
    path: string,
    payload: unknown,
  ): Promise<{ ok: true; body: unknown } | { ok: false; warning: string }> {
    if (!token) {
      return {
        ok: false,
        warning: "Worker bot-internal API token is not configured.",
      };
    }

    try {
      const response = await fetchFn(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;

      if (!response.ok) {
        const errMsg =
          typeof body?.error === "string"
            ? body.error
            : `Worker API returned HTTP ${response.status}.`;
        logger.warn("worker_bot_client_http_error", {
          path,
          status: response.status,
          error: errMsg,
        });
        return {
          ok: false,
          warning: GENERIC_WORKER_UNAVAILABLE,
        };
      }

      return { ok: true, body };
    } catch (err: unknown) {
      logger.warn("worker_bot_client_network_error", {
        path,
        error: serializeError(err),
      });
      return {
        ok: false,
        warning: GENERIC_WORKER_UNAVAILABLE,
      };
    }
  }

  async function postJson(
    path: string,
    payload: unknown,
  ): Promise<BotProvisionResponse> {
    const res = await postRawJson(path, payload);
    if (!res.ok) {
      return {
        ok: false,
        server: null,
        mapSwitched: false,
        warning: res.warning,
      };
    }
    return normalizeResponse(res.body);
  }

  return {
    provisionServer: (payload) =>
      postJson("/api/bot-internal/servers/provision", payload),
    rerollServer: (payload) =>
      postJson("/api/bot-internal/servers/reroll", payload),
    provisionCupMatchServer: async (payload) => {
      const res = await postRawJson(
        "/api/bot-internal/competitions/provision",
        payload,
      );
      if (!res.ok) {
        return {
          ok: false,
          server: null,
          mapSwitched: false,
          poolSwitched: false,
          mapSlug: null,
          warning: res.warning,
        };
      }
      return normalizeCupResponse(res.body);
    },
    provisionCeremonialDm: async (payload) => {
      const res = await postRawJson(
        "/api/bot-internal/competitions/provision-dm",
        payload,
      );
      if (!res.ok) {
        return {
          ok: false,
          server: null,
          mapSwitched: false,
          mapSlug: null,
          warning: res.warning,
        };
      }
      return normalizeCeremonialDmResponse(res.body);
    },
    probeCommunityServers: async (payload) => {
      const res = await postRawJson(
        "/api/bot-internal/community-servers/probe",
        payload,
      );
      if (!res.ok) {
        return {
          ok: false,
          servers: [],
          warning: res.warning,
        };
      }
      return normalizeCommunityProbeResponse(res.body);
    },
  };
}
