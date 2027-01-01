import { describe, expect, it, vi } from "vitest";
import { sanitizeAuditPayload } from "../src/lib/admin/audit.js";
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  getSessionCookieName,
  hashSessionToken,
  isSessionExpired,
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_IDLE_TIMEOUT_MS,
  verifyCsrfToken,
} from "../src/lib/admin/session.js";
import {
  buildSteamLoginUrl,
  STEAM_OPENID_ENDPOINT,
  verifySteamCallback,
} from "../src/lib/admin/steamOpenId.js";
import {
  validateDemoUpload,
  validatePk3Upload,
  validateThumbnailUpload,
} from "../src/lib/admin/uploads.js";
import {
  buildServerCfgSnippet,
  buildSidecarConfigJson,
  generateServerApiToken,
  hashServerApiToken,
} from "../src/lib/admin/serverTokens.js";
import { getWebEnv } from "../src/lib/env.js";
import { resolveMapImageUrl } from "../src/lib/mapImages.js";
import {
  buildLoginNextCookieHeader,
  buildLoginStateCookieHeader,
  getLoginNextCookieName,
  getLoginStateCookieName,
} from "../src/lib/playerSession.js";

describe("Steam OpenID 2.0", () => {
  it("anchors return_to and realm strictly to PUBLIC_SITE_URL", () => {
    const loginUrl = new URL(buildSteamLoginUrl("https://warforkranked.com/ignored-path"));
    expect(loginUrl.origin + loginUrl.pathname).toBe(STEAM_OPENID_ENDPOINT);
    expect(loginUrl.searchParams.get("openid.return_to")).toBe(
      "https://warforkranked.com/auth/steam/callback",
    );
    expect(loginUrl.searchParams.get("openid.realm")).toBe(
      "https://warforkranked.com",
    );
  });

  it("verifies valid Steam OpenID assertion and rejects forged return_to, op_endpoint, claimed_id, and invalid assertions", async () => {
    const baseParams = new URLSearchParams({
      "openid.ns": "http://specs.openid.net/auth/2.0",
      "openid.mode": "id_res",
      "openid.op_endpoint": STEAM_OPENID_ENDPOINT,
      "openid.claimed_id": "https://steamcommunity.com/openid/id/76561198139745024",
      "openid.identity": "https://steamcommunity.com/openid/id/76561198139745024",
      "openid.return_to": "https://warforkranked.com/auth/steam/callback?state=nonce1234567890abcdef",
      "openid.response_nonce": "2026-12-15T00:00:00Zabc",
      "openid.assoc_handle": "1234",
      "openid.signed":
        "signed,op_endpoint,claimed_id,identity,return_to,response_nonce",
      "openid.sig": "sig==",
    });

    const validFetch = vi.fn(async () => {
      return new Response("ns:http://specs.openid.net/auth/2.0\nis_valid:true\n", {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const okRes = await verifySteamCallback(
      baseParams,
      "https://warforkranked.com",
      validFetch,
      "nonce1234567890abcdef",
    );
    expect(okRes).toEqual({ ok: true, steamId: "76561198139745024" });

    // Mismatched signed state in openid.return_to (Login CSRF defense)
    expect(
      (
        await verifySteamCallback(
          baseParams,
          "https://warforkranked.com",
          validFetch,
          "different_tossed_state_nonce",
        )
      ).ok,
    ).toBe(false);

    // Missing mandatory openid.signed field (response_nonce)
    const unsignedNonce = new URLSearchParams(baseParams);
    unsignedNonce.set(
      "openid.signed",
      "signed,op_endpoint,claimed_id,identity,return_to",
    );
    expect(
      (
        await verifySteamCallback(
          unsignedNonce,
          "https://warforkranked.com",
          validFetch,
          "nonce1234567890abcdef",
        )
      ).ok,
    ).toBe(false);

    // Forged return_to origin
    const forgedReturn = new URLSearchParams(baseParams);
    forgedReturn.set(
      "openid.return_to",
      "https://evil.example/auth/steam/callback",
    );
    expect(
      (
        await verifySteamCallback(
          forgedReturn,
          "https://warforkranked.com",
          validFetch,
        )
      ).ok,
    ).toBe(false);

    // Invalid op_endpoint
    const badEndpoint = new URLSearchParams(baseParams);
    badEndpoint.set("openid.op_endpoint", "https://evil.example/openid");
    expect(
      (
        await verifySteamCallback(
          badEndpoint,
          "https://warforkranked.com",
          validFetch,
        )
      ).ok,
    ).toBe(false);

    // Invalid claimed_id
    const badClaim = new URLSearchParams(baseParams);
    badClaim.set("openid.claimed_id", "https://steamcommunity.com/openid/id/123");
    badClaim.set("openid.identity", "https://steamcommunity.com/openid/id/123");
    expect(
      (
        await verifySteamCallback(
          badClaim,
          "https://warforkranked.com",
          validFetch,
        )
      ).ok,
    ).toBe(false);

    // Duplicate OpenID parameter pollution (S3-01) must be rejected before calling Steam
    const pollutedClaim = new URLSearchParams(baseParams);
    pollutedClaim.append(
      "openid.claimed_id",
      "https://steamcommunity.com/openid/id/76561198999999999",
    );
    const pollutedRes = await verifySteamCallback(
      pollutedClaim,
      "https://warforkranked.com",
      validFetch,
      "nonce1234567890abcdef",
    );
    expect(pollutedRes.ok).toBe(false);

    // Duplicate state query param must be rejected
    const dupState = new URLSearchParams(baseParams);
    dupState.append("state", "nonce1234567890abcdef");
    dupState.append("state", "evil");
    expect(
      (
        await verifySteamCallback(
          dupState,
          "https://warforkranked.com",
          validFetch,
          "nonce1234567890abcdef",
        )
      ).ok,
    ).toBe(false);

    // Invalid openid.ns must be rejected
    const badNs = new URLSearchParams(baseParams);
    badNs.set("openid.ns", "http://evil.example/ns");
    expect(
      (
        await verifySteamCallback(
          badNs,
          "https://warforkranked.com",
          validFetch,
          "nonce1234567890abcdef",
        )
      ).ok,
    ).toBe(false);

    // Steam returns is_valid:false
    const invalidFetch = vi.fn(async () => {
      return new Response("ns:http://specs.openid.net/auth/2.0\nis_valid:false\n", {
        status: 200,
      });
    }) as unknown as typeof fetch;
    expect(
      (
        await verifySteamCallback(
          baseParams,
          "https://warforkranked.com",
          invalidFetch,
        )
      ).ok,
    ).toBe(false);
  });
});

describe("Session hardening, CSRF & fail-closed env", () => {
  it("uses __Host-wf_session with Secure over HTTPS and wf_session over HTTP", () => {
    expect(getSessionCookieName("https://warforkranked.com")).toBe(
      "__Host-wf_session",
    );
    expect(getSessionCookieName("http://127.0.0.1:4321")).toBe("wf_session");

    const httpsCookie = buildSessionCookieHeader("rawtoken123", {
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(httpsCookie).toContain("__Host-wf_session=rawtoken123");
    expect(httpsCookie).toContain("HttpOnly");
    expect(httpsCookie).toContain("Secure");
    expect(httpsCookie).toContain("SameSite=Lax");
    expect(httpsCookie).toContain("Path=/");

    const cleared = buildClearSessionCookieHeader({
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(cleared).toContain("Max-Age=0");

    // __Host- prefix + Path=/ + Secure on login state/next cookies over HTTPS
    expect(getLoginStateCookieName("https://warforkranked.com")).toBe(
      "__Host-wf_login_state",
    );
    expect(getLoginNextCookieName("https://warforkranked.com")).toBe(
      "__Host-wf_login_next",
    );
    const stateCookie = buildLoginStateCookieHeader("abc123", {
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(stateCookie).toContain("__Host-wf_login_state=abc123");
    expect(stateCookie).toContain("Path=/");
    expect(stateCookie).toContain("Secure");
    expect(stateCookie).toContain("HttpOnly");

    const nextCookie = buildLoginNextCookieHeader("/admin", {
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(nextCookie).toContain("__Host-wf_login_next=%2Fadmin");
    expect(nextCookie).toContain("Path=/");
    expect(nextCookie).toContain("Secure");
  });

  it("hashes session tokens deterministically and enforces 4h idle / 12h absolute TTL", () => {
    const h = hashSessionToken("secret-token");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toBe("secret-token");

    const start = 1_700_000_000_000;
    const active = {
      lastSeenAt: new Date(start),
      expiresAt: new Date(start + SESSION_ABSOLUTE_TTL_MS),
    };
    expect(isSessionExpired(active, start + 1000)).toBe(false);
    expect(isSessionExpired(active, start + SESSION_IDLE_TIMEOUT_MS)).toBe(true);
    expect(
      isSessionExpired(
        {
          lastSeenAt: new Date(start + SESSION_ABSOLUTE_TTL_MS - 1000),
          expiresAt: new Date(start + SESSION_ABSOLUTE_TTL_MS),
        },
        start + SESSION_ABSOLUTE_TTL_MS,
      ),
    ).toBe(true);

    expect(verifyCsrfToken({ csrfToken: "abc123" }, "abc123")).toBe(true);
    expect(verifyCsrfToken({ csrfToken: "abc123" }, "abc124")).toBe(false);
    expect(verifyCsrfToken({ csrfToken: "abc123" }, null)).toBe(false);
  });

  it("fails closed when ADMIN_DEV_BYPASS=true in production", () => {
    expect(() =>
      getWebEnv({
        NODE_ENV: "production",
        ADMIN_DEV_BYPASS: "true",
        ADMIN_DEV_STEAM_ID: "76561198139745024",
      }),
    ).toThrow(/ADMIN_DEV_BYPASS/);

    const devEnv = getWebEnv({
      NODE_ENV: "development",
      ADMIN_DEV_BYPASS: "true",
      ADMIN_DEV_STEAM_ID: "76561198139745024",
    });
    expect(devEnv.adminDevBypass).toBe(true);
    expect(devEnv.adminDevSteamId).toBe("76561198139745024");
  });
});

describe("Audit sanitization, upload validation & map image R2 preference", () => {
  it("redacts sensitive fields while keeping non-secret R2 keys and fingerprints", () => {
    const sanitized = sanitizeAuditPayload({
      slug: "eu-duel-1",
      rconPassword: "super-secret-password",
      rconPasswordEnc: "iv:tag:cipher",
      r2SecretAccessKey: "secret-r2",
      csrfToken: "csrf-val",
      pk3R2Key: "maps/pk3/36dm22.pk3",
      thumbnailR2Key: "maps/thumbnails/36dm22.webp",
      sftpHostKeyFingerprint: "SHA256:abcdef",
    });

    expect(sanitized.rconPassword).toBe("[REDACTED]");
    expect(sanitized.rconPasswordEnc).toBe("[REDACTED]");
    expect(sanitized.r2SecretAccessKey).toBe("[REDACTED]");
    expect(sanitized.csrfToken).toBe("[REDACTED]");
    expect(sanitized.pk3R2Key).toBe("maps/pk3/36dm22.pk3");
    expect(sanitized.thumbnailR2Key).toBe("maps/thumbnails/36dm22.webp");
    expect(sanitized.sftpHostKeyFingerprint).toBe("SHA256:abcdef");
  });

  it("validates thumbnail magic bytes, .pk3 ZIP header, and .wfdz22 demo filenames", () => {
    const pngBuf = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
    ]);
    expect(validateThumbnailUpload("map.png", pngBuf).ext).toBe("png");
    expect(() => validateThumbnailUpload("map.webp", pngBuf)).toThrow();

    // Minimal valid ZIP (1 stored entry "maps/custom.bsp" + Central Directory + EOCD)
    const entryName = Buffer.from("maps/custom.bsp", "utf8");
    const lfh = Buffer.alloc(30 + entryName.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(entryName.length, 26);
    entryName.copy(lfh, 30);
    const cd = Buffer.alloc(46 + entryName.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entryName.length, 28);
    entryName.copy(cd, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(lfh.length, 16);
    const zipBuf = Buffer.concat([lfh, cd, eocd]);
    expect(validatePk3Upload("custom_map.pk3", zipBuf).safeFilename).toBe(
      "custom_map.pk3",
    );
    expect(() =>
      validatePk3Upload("custom_map.pk3", Buffer.from("not-a-zip")),
    ).toThrow();
    expect(() => validatePk3Upload("../evil.pk3", zipBuf)).toThrow();

    expect(
      validateDemoUpload("match_1.wfdz22", Buffer.from("demo")).safeFilename,
    ).toBe("match_1.wfdz22");
    expect(() =>
      validateDemoUpload("match_1.exe", Buffer.from("demo")),
    ).toThrow();
  });

  it("prefers R2 thumbnail URL when thumbnail_r2_key is set and falls back locally", () => {
    const env = getWebEnv({
      PUBLIC_SITE_URL: "https://warforkranked.com",
      R2_PUBLIC_BASE_URL: "https://files.warforkranked.com",
    });

    expect(
      resolveMapImageUrl("wfdm12", "maps/thumbnails/wfdm12.webp", env),
    ).toBe("https://files.warforkranked.com/maps/thumbnails/wfdm12.webp");

    const localFallback = resolveMapImageUrl("wfdm12", null, env);
    expect(localFallback).toBe("/maps/wfdm12.webp");
  });

  it("generates wfr_ sidecar tokens, hashes to SHA-256 hex, and builds host config snippets", () => {
    const token = generateServerApiToken();
    expect(token.startsWith("wfr_")).toBe(true);
    expect(token.length).toBeGreaterThan(40);

    const hash = hashServerApiToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(token);

    const sidecarJson = JSON.parse(
      buildSidecarConfigJson({
        hubUrl: "https://warforkranked.com/",
        slug: "eu-de-1",
        apiToken: token,
      }),
    );
    expect(sidecarJson.hubUrl).toBe("https://warforkranked.com");
    expect(sidecarJson.instances[0].slug).toBe("eu-de-1");
    expect(sidecarJson.instances[0].apiToken).toBe(token);

    const cfg = buildServerCfgSnippet("eu-de-1");
    expect(cfg).toContain('set sv_ip6 ""');
    expect(cfg).toContain('set wf_ranked_server_slug "eu-de-1"');
    expect(cfg).toContain('set sv_useSteamAuth "1"');
    expect(cfg).toContain('set g_disable_vote_numbots "1"');
    expect(cfg).toContain('set g_disable_vote_maxteamplayers "1"');
  });
});
