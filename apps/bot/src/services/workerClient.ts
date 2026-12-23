import type {
  BotInternalProvision,
  BotInternalReroll,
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

export interface WorkerBotClient {
  provisionServer(payload: BotInternalProvision): Promise<BotProvisionResponse>;
  rerollServer(payload: BotInternalReroll): Promise<BotProvisionResponse>;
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

export function createWorkerBotClient(
  options: WorkerBotClientOptions,
): WorkerBotClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const token = options.token?.trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const logger = options.logger ?? defaultLogger;

  async function postJson(
    path: string,
    payload: unknown,
  ): Promise<BotProvisionResponse> {
    if (!token) {
      return {
        ok: false,
        server: null,
        mapSwitched: false,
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
          server: null,
          mapSwitched: false,
          warning: GENERIC_WORKER_UNAVAILABLE,
        };
      }

      return normalizeResponse(body);
    } catch (err: unknown) {
      logger.warn("worker_bot_client_network_error", {
        path,
        error: serializeError(err),
      });
      return {
        ok: false,
        server: null,
        mapSwitched: false,
        warning: GENERIC_WORKER_UNAVAILABLE,
      };
    }
  }

  return {
    provisionServer: (payload) =>
      postJson("/api/bot-internal/servers/provision", payload),
    rerollServer: (payload) =>
      postJson("/api/bot-internal/servers/reroll", payload),
  };
}
