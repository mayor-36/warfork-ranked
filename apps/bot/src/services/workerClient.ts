import type {
  BotInternalProvision,
  BotInternalReroll,
} from "@warfork-ranked/shared";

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
}

const DEFAULT_TIMEOUT_MS = 10_000;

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
        return {
          ok: false,
          server: null,
          mapSwitched: false,
          warning: errMsg,
        };
      }

      return normalizeResponse(body);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Unknown network error";
      return {
        ok: false,
        server: null,
        mapSwitched: false,
        warning: `Failed to reach worker server-control API: ${message}`,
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
