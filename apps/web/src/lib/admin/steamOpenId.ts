import { timingSafeEqual } from "node:crypto";
import { isValidSteamId64 } from "@warfork-ranked/shared";

export const STEAM_OPENID_ENDPOINT = "https://steamcommunity.com/openid/login";
export const STEAM_OPENID_NS = "http://specs.openid.net/auth/2.0";
export const STEAM_CLAIMED_ID_REGEX =
  /^https:\/\/steamcommunity\.com\/openid\/id\/(7656\d{13})$/;

const REQUIRED_SIGNED_FIELDS = [
  "op_endpoint",
  "claimed_id",
  "identity",
  "return_to",
  "response_nonce",
] as const;

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function buildSteamLoginUrl(
  publicSiteUrl: string,
  state?: string,
): string {
  const siteOrigin = new URL(publicSiteUrl).origin;
  const returnTo = state
    ? `${siteOrigin}/auth/steam/callback?state=${encodeURIComponent(state)}`
    : `${siteOrigin}/auth/steam/callback`;

  const params = new URLSearchParams({
    "openid.ns": STEAM_OPENID_NS,
    "openid.mode": "checkid_setup",
    "openid.return_to": returnTo,
    "openid.realm": siteOrigin,
    "openid.identity": `${STEAM_OPENID_NS}/identifier_select`,
    "openid.claimed_id": `${STEAM_OPENID_NS}/identifier_select`,
  });

  return `${STEAM_OPENID_ENDPOINT}?${params.toString()}`;
}

export type SteamCallbackVerifyResult =
  | { ok: true; steamId: string }
  | { ok: false; reason: string };

/**
 * Verifies a Steam OpenID 2.0 callback strictly:
 * 1. Anchors `openid.return_to` to `PUBLIC_SITE_URL` (never trusts Host header).
 * 2. Validates `openid.op_endpoint`, `openid.claimed_id`, and `openid.identity`.
 * 3. Performs server-to-server `openid.mode=check_authentication` against Steam.
 */
export async function verifySteamCallback(
  searchParams: URLSearchParams,
  publicSiteUrl: string,
  fetchFn: typeof fetch = fetch,
  expectedState?: string,
): Promise<SteamCallbackVerifyResult> {
  const mode = searchParams.get("openid.mode");
  if (mode !== "id_res") {
    return {
      ok: false,
      reason: `Unexpected openid.mode "${mode ?? ""}" (expected id_res).`,
    };
  }

  const opEndpoint = searchParams.get("openid.op_endpoint");
  if (opEndpoint !== STEAM_OPENID_ENDPOINT) {
    return {
      ok: false,
      reason: "Invalid openid.op_endpoint.",
    };
  }

  const responseNonce = searchParams.get("openid.response_nonce")?.trim() ?? "";
  if (!responseNonce) {
    return {
      ok: false,
      reason: "Missing openid.response_nonce.",
    };
  }

  const signedRaw = searchParams.get("openid.signed") ?? "";
  const signedFields = new Set(
    signedRaw
      .split(",")
      .map((field) => field.trim())
      .filter(Boolean),
  );
  for (const requiredField of REQUIRED_SIGNED_FIELDS) {
    if (!signedFields.has(requiredField)) {
      return {
        ok: false,
        reason: `openid.signed is missing required field "${requiredField}".`,
      };
    }
  }

  const expectedReturnTo = `${new URL(publicSiteUrl).origin}/auth/steam/callback`;
  const returnTo = searchParams.get("openid.return_to") ?? "";
  let parsedReturnTo: URL;
  try {
    parsedReturnTo = new URL(returnTo);
  } catch {
    return { ok: false, reason: "Malformed openid.return_to URL." };
  }

  if (
    parsedReturnTo.origin + parsedReturnTo.pathname !== expectedReturnTo
  ) {
    return {
      ok: false,
      reason: "openid.return_to origin/path mismatch.",
    };
  }

  if (expectedState !== undefined) {
    const signedState = parsedReturnTo.searchParams.get("state") ?? "";
    if (!safeEqualStrings(expectedState, signedState)) {
      return {
        ok: false,
        reason: "openid.return_to state nonce mismatch.",
      };
    }
  }

  const claimedId = searchParams.get("openid.claimed_id") ?? "";
  const identity = searchParams.get("openid.identity") ?? "";
  if (claimedId !== identity) {
    return {
      ok: false,
      reason: "openid.claimed_id does not match openid.identity.",
    };
  }

  const match = STEAM_CLAIMED_ID_REGEX.exec(claimedId);
  if (!match || !match[1] || !isValidSteamId64(match[1])) {
    return {
      ok: false,
      reason: "Invalid Steam claimed_id format.",
    };
  }
  const steamId = match[1];

  // Build check_authentication POST payload using all openid.* params received
  const verifyParams = new URLSearchParams();
  for (const [key, value] of searchParams.entries()) {
    if (key.startsWith("openid.")) {
      verifyParams.set(key, value);
    }
  }
  verifyParams.set("openid.mode", "check_authentication");

  let response: Response;
  try {
    response = await fetchFn(STEAM_OPENID_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: verifyParams.toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `Failed to contact Steam OpenID endpoint: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: `Steam OpenID check_authentication returned HTTP ${response.status}.`,
    };
  }

  const bodyText = await response.text();
  const lines = bodyText.split(/\r?\n/).map((line) => line.trim());
  const isValid = lines.includes("is_valid:true");
  if (!isValid) {
    return {
      ok: false,
      reason: "Steam OpenID check_authentication rejected assertion (is_valid != true).",
    };
  }

  return { ok: true, steamId };
}
