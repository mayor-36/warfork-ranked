import {
  isValidSteamId64,
  normalizeCountryCode,
  normalizeSteamAvatarHash,
  normalizeSteamPersonaName,
  steamPlayerSummariesResponseSchema,
  type CountryCode,
} from "@warfork-ranked/shared";

export const STEAM_PLAYER_SUMMARIES_URL =
  "https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/";
export const STEAM_PLAYER_SUMMARIES_MAX_BATCH = 100;
export const DEFAULT_STEAM_API_TIMEOUT_MS = 10_000;

export type SteamCountriesErrorKind =
  | "rate_limited"
  | "auth_error"
  | "transient_error";

export type FetchSteamCountriesResult =
  | {
      ok: true;
      countriesBySteamId: Map<string, CountryCode | null>;
      avatarsBySteamId: Map<string, string | null>;
      personaNamesBySteamId: Map<string, string | null>;
      returnedCount: number;
    }
  | {
      ok: false;
      kind: SteamCountriesErrorKind;
      status?: number;
      message: string;
    };

export interface FetchSteamCountriesOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  endpointUrl?: string;
  signal?: AbortSignal;
}

/**
 * Strips any `key=...` query parameter from error messages or logs so
 * `STEAM_WEB_API_KEY` is never exposed.
 */
export function redactSteamApiKey(text: string): string {
  return text.replace(/key=[^&\s]+/gi, "key=[REDACTED]");
}

function redactWithLiteralKey(text: string, apiKey: string): string {
  let redacted = redactSteamApiKey(text);
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length > 0) {
    if (redacted.includes(trimmedKey)) {
      redacted = redacted.split(trimmedKey).join("[REDACTED]");
    }
    const encodedKey = encodeURIComponent(trimmedKey);
    if (encodedKey !== trimmedKey && redacted.includes(encodedKey)) {
      redacted = redacted.split(encodedKey).join("[REDACTED]");
    }
  }
  return redacted;
}

/**
 * Fetches player country codes (`loccountrycode`) for up to 100 SteamID64s
 * via Steam's `ISteamUser/GetPlayerSummaries/v0002/` API.
 */
export async function fetchSteamPlayerCountries(
  steamIds: readonly string[],
  apiKey: string,
  options: FetchSteamCountriesOptions = {},
): Promise<FetchSteamCountriesResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_STEAM_API_TIMEOUT_MS;
  const endpointUrl = options.endpointUrl ?? STEAM_PLAYER_SUMMARIES_URL;

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of steamIds) {
    const trimmed = raw.trim();
    if (!isValidSteamId64(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    deduped.push(trimmed);
  }

  if (deduped.length === 0) {
    return {
      ok: true,
      countriesBySteamId: new Map(),
      avatarsBySteamId: new Map(),
      personaNamesBySteamId: new Map(),
      returnedCount: 0,
    };
  }

  if (deduped.length > STEAM_PLAYER_SUMMARIES_MAX_BATCH) {
    throw new Error(
      `Steam GetPlayerSummaries accepts at most ${STEAM_PLAYER_SUMMARIES_MAX_BATCH} SteamID64s per request (received ${deduped.length}).`,
    );
  }

  const trimmedKey = apiKey.trim();
  const url = `${endpointUrl}?key=${encodeURIComponent(trimmedKey)}&steamids=${encodeURIComponent(deduped.join(","))}`;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
      signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const kind: SteamCountriesErrorKind =
        response.status === 429
          ? "rate_limited"
          : response.status === 401 || response.status === 403
            ? "auth_error"
            : "transient_error";
      const statusText = response.statusText ? ` ${response.statusText}` : "";
      return {
        ok: false,
        kind,
        status: response.status,
        message: redactWithLiteralKey(
          `Steam GetPlayerSummaries returned HTTP ${response.status}${statusText}`,
          trimmedKey,
        ),
      };
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (jsonErr: unknown) {
      const detail =
        jsonErr instanceof Error ? jsonErr.message : String(jsonErr);
      return {
        ok: false,
        kind: "transient_error",
        status: response.status,
        message: redactWithLiteralKey(
          `Steam GetPlayerSummaries returned invalid JSON: ${detail}`,
          trimmedKey,
        ),
      };
    }

    const parsed = steamPlayerSummariesResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        ok: false,
        kind: "transient_error",
        status: response.status,
        message: redactWithLiteralKey(
          "Steam GetPlayerSummaries response failed schema validation",
          trimmedKey,
        ),
      };
    }

    const countriesBySteamId = new Map<string, CountryCode | null>();
    const avatarsBySteamId = new Map<string, string | null>();
    const personaNamesBySteamId = new Map<string, string | null>();
    for (const steamId of deduped) {
      countriesBySteamId.set(steamId, null);
      avatarsBySteamId.set(steamId, null);
      personaNamesBySteamId.set(steamId, null);
    }

    let returnedCount = 0;
    for (const player of parsed.data.response.players) {
      if (!seen.has(player.steamid)) {
        continue;
      }
      returnedCount += 1;
      countriesBySteamId.set(
        player.steamid,
        normalizeCountryCode(player.loccountrycode),
      );
      avatarsBySteamId.set(
        player.steamid,
        normalizeSteamAvatarHash(
          player.avatarhash,
          player.avatarfull ?? player.avatarmedium ?? player.avatar,
        ),
      );
      personaNamesBySteamId.set(
        player.steamid,
        normalizeSteamPersonaName(player.personaname),
      );
    }

    return {
      ok: true,
      countriesBySteamId,
      avatarsBySteamId,
      personaNamesBySteamId,
      returnedCount,
    };
  } catch (err: unknown) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      kind: "transient_error",
      message: redactWithLiteralKey(
        `Steam GetPlayerSummaries request failed: ${rawMessage}`,
        trimmedKey,
      ),
    };
  }
}
