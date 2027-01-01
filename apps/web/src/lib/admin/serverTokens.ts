import { createHash, randomBytes } from "node:crypto";

export const SERVER_API_TOKEN_PREFIX = "wfr_";

/**
 * Generates a high-entropy per-server sidecar Bearer token (`wfr_<base64url>`).
 * Matches `apps/worker/src/http/auth.ts` format byte-for-byte.
 */
export function generateServerApiToken(): string {
  return `${SERVER_API_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/**
 * Computes the lowercase SHA-256 hex digest stored in `servers.api_token_hash`.
 */
export function hashServerApiToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Builds a ready-to-paste `/etc/warfork-ranked/sidecar.json` snippet for a server host.
 */
export function buildSidecarConfigJson(params: {
  hubUrl: string;
  slug: string;
  apiToken: string;
  basewfPath?: string | null;
}): string {
  const config = {
    hubUrl: params.hubUrl.replace(/\/+$/, ""),
    pollMatchIntervalMs: 250,
    syncRatingsIntervalSec: 30,
    syncModerationIntervalSec: 15,
    requestTimeoutSec: 5,
    instances: [
      {
        slug: params.slug,
        basewfPath:
          params.basewfPath?.trim() ||
          "/home/warfork/.local/share/warfork-2.1/basewf",
        apiToken: params.apiToken,
      },
    ],
  };
  return JSON.stringify(config, null, 2);
}

/**
 * Builds a ready-to-paste Warfork `server.cfg` / `dedicated_autoexec.cfg` snippet.
 */
export function buildServerCfgSnippet(slug: string): string {
  return [
    'set sv_ip6 ""',
    'set sv_useSteamAuth "1"',
    'set g_autorecord "1"',
    'set g_autorecord_maxdemos "200"',
    `set wf_ranked_server_slug "${slug}"`,
    'set wf_ranked_steamid_key "steam_id"',
    'set g_gametype "duel_ranked"',
    'set g_disable_vote_gametype "1"',
    'set g_disable_vote_numbots "1"',
    'set g_disable_vote_maxteamplayers "1"',
  ].join("\n");
}
