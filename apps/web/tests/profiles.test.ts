import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COUNTRY_CODES } from "@warfork-ranked/shared";
import {
  appendClearPlayerCookies,
  buildClearPlayerRegionCookieHeader,
  buildClearPlayerSteamCookieHeader,
  buildPlayerRegionCookieHeader,
  buildPlayerSteamCookieHeader,
  readPreferredRegionCookie,
} from "../src/lib/playerSession.js";
import {
  isPlayerActionPath,
  isPlayerMatchFlagPath,
  isPlayerMatchFlagStatusPath,
  isPlayerProfilePath,
  selectRateLimiterBucket,
} from "../src/lib/requestGuards.js";
import {
  mapProfileValidationErrorToCode,
  PROFILE_ERROR_MESSAGES,
  PROFILE_NOTICE_MESSAGES,
  resolveProfileError,
  resolveProfileNotice,
} from "../src/lib/profileMessages.js";

describe("Self-hosted country flag SVG assets", () => {
  it("bundles a safe self-hosted 4:3 SVG for every ISO country code in COUNTRY_CODES", () => {
    const flagsDir = resolve(import.meta.dirname, "..", "public", "flags");
    expect(existsSync(resolve(flagsDir, "LICENSE.txt"))).toBe(true);

    for (const code of COUNTRY_CODES) {
      const filePath = resolve(flagsDir, `${code.toLowerCase()}.svg`);
      expect(existsSync(filePath), `Missing SVG flag for ${code}`).toBe(true);
      const content = readFileSync(filePath, "utf8");
      expect(content).toContain("<svg");
      expect(content.toLowerCase()).not.toContain("<script");
      expect(content).not.toMatch(/\son[a-z]+\s*=/i);
    }
  });
});

describe("Phase 3 player action path guards", () => {
  it("matches /profile, /profile/*, and /matches/[id]/flag strictly", () => {
    expect(isPlayerProfilePath("/profile")).toBe(true);
    expect(isPlayerProfilePath("/profile/discord")).toBe(true);
    expect(isPlayerProfilePath("/profile/match-flag-status")).toBe(true);
    expect(isPlayerProfilePath("/profiles")).toBe(false);

    expect(isPlayerMatchFlagPath("/matches/42/flag")).toBe(true);
    expect(isPlayerMatchFlagPath("/matches/42/flag/")).toBe(true);
    expect(isPlayerMatchFlagPath("/matches/abc/flag")).toBe(false);
    expect(isPlayerMatchFlagPath("/matches/42")).toBe(false);

    expect(isPlayerActionPath("/profile")).toBe(true);
    expect(isPlayerActionPath("/profile/discord")).toBe(true);
    expect(isPlayerActionPath("/matches/99/flag")).toBe(true);
    expect(isPlayerActionPath("/clips/12/actions")).toBe(true);
    expect(isPlayerActionPath("/leaderboard")).toBe(false);
    expect(isPlayerActionPath("/api/v1/players/76561198000000001")).toBe(false);

    // H1: match-flag-status & GET /profile use profileRead; POST /profile* uses profileAction
    expect(isPlayerMatchFlagStatusPath("/profile/match-flag-status")).toBe(true);
    expect(isPlayerMatchFlagStatusPath("/profile/match-flag-status/")).toBe(true);
    expect(isPlayerMatchFlagStatusPath("/profile")).toBe(false);

    expect(selectRateLimiterBucket("/profile/match-flag-status", "GET")).toBe(
      "profileRead",
    );
    expect(selectRateLimiterBucket("/profile", "GET")).toBe("profileRead");
    expect(selectRateLimiterBucket("/profile", "POST")).toBe("profileAction");
    expect(selectRateLimiterBucket("/profile/discord", "POST")).toBe(
      "profileAction",
    );
    expect(selectRateLimiterBucket("/matches/42/flag", "POST")).toBe(
      "matchFlag",
    );
  });

  it("maps fixed profile notice/error codes and rejects arbitrary URL text (L4)", () => {
    expect(resolveProfileNotice("saved")).toBe(PROFILE_NOTICE_MESSAGES.saved);
    expect(resolveProfileNotice("discord_unlinked")).toBe(
      PROFILE_NOTICE_MESSAGES.discord_unlinked,
    );
    expect(resolveProfileNotice("Your account is compromised")).toBeNull();
    expect(resolveProfileNotice("__proto__")).toBeNull();

    expect(resolveProfileError("name_taken")).toBe(
      PROFILE_ERROR_MESSAGES.name_taken,
    );
    expect(resolveProfileError("unlink_active_pickup")).toBe(
      PROFILE_ERROR_MESSAGES.unlink_active_pickup,
    );
    expect(resolveProfileError("Visit evil.example.com")).toBeNull();
    expect(resolveProfileError("constructor")).toBeNull();

    expect(mapProfileValidationErrorToCode(["preferredNameRaw"])).toBe(
      "invalid_name",
    );
    expect(mapProfileValidationErrorToCode(["twitchInput"])).toBe(
      "invalid_twitch",
    );
    expect(mapProfileValidationErrorToCode(["youtubeInput"])).toBe(
      "invalid_youtube",
    );
    expect(mapProfileValidationErrorToCode(["countryCode"])).toBe(
      "invalid_country",
    );
    expect(mapProfileValidationErrorToCode(["defaultRegion"])).toBe(
      "invalid_region",
    );
    expect(mapProfileValidationErrorToCode([])).toBe("invalid_profile");
  });
});

describe("Phase 3 hint & default region cookies", () => {
  const httpsEnv = { publicSiteUrl: "https://warforkranked.com" };

  it("builds and clears wf_player_steam and wf_region cookies safely", () => {
    const steamCookie = buildPlayerSteamCookieHeader(
      "76561198139745024",
      httpsEnv,
    );
    expect(steamCookie).toContain("wf_player_steam=76561198139745024");
    expect(steamCookie).toContain("SameSite=Lax");
    expect(steamCookie).toContain("Secure");
    expect(steamCookie).not.toContain("HttpOnly");

    const badSteam = buildPlayerSteamCookieHeader("not-a-steam-id", httpsEnv);
    expect(badSteam).toContain("Max-Age=0");

    const regionCookie = buildPlayerRegionCookieHeader("eu-west", httpsEnv);
    expect(regionCookie).toContain("wf_region=eu-west");
    expect(regionCookie).toContain("Secure");

    const invalidRegion = buildPlayerRegionCookieHeader("na-west", httpsEnv);
    expect(invalidRegion).toContain("Max-Age=0");

    expect(buildClearPlayerSteamCookieHeader(httpsEnv)).toContain("Max-Age=0");
    expect(buildClearPlayerRegionCookieHeader(httpsEnv)).toContain("Max-Age=0");

    const headers = new Headers();
    appendClearPlayerCookies(headers, httpsEnv);
    const setCookies = headers.getSetCookie();
    expect(setCookies).toHaveLength(4);
    expect(setCookies.some((c) => c.startsWith("__Host-wf_player_session="))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("wf_player_hint="))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("wf_player_steam="))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("wf_region="))).toBe(true);
  });

  it("reads valid enabled regions from wf_region cookie and ignores invalid values", () => {
    expect(
      readPreferredRegionCookie(
        new Request("https://warforkranked.com/", {
          headers: { cookie: "wf_region=eu-west; wf_player_hint=1" },
        }),
      ),
    ).toBe("eu-west");

    expect(
      readPreferredRegionCookie(
        new Request("https://warforkranked.com/", {
          headers: { cookie: "wf_region=na-west" },
        }),
      ),
    ).toBeNull();

    expect(
      readPreferredRegionCookie(new Request("https://warforkranked.com/")),
    ).toBeNull();
  });
});
