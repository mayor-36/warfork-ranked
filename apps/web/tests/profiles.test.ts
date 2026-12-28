import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import { type Database } from "@warfork-ranked/db";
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
import { listPublicCompetitions } from "../src/lib/queries/competitions.js";
import { getMatchDetail } from "../src/lib/queries/matches.js";
import { loadPublicModerationContext } from "../src/lib/queries/moderation.js";
import { getPlayerProfile } from "../src/lib/queries/players.js";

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

interface MockPlayerState {
  steamId: string;
  latestName: string;
  latestNameRaw: string;
  steamCountryCode: string | null;
  profileCountryCode?: string | null;
  countryCodeOverridden?: boolean;
  hasProfileRow?: boolean;
  obscureName?: boolean;
  hideProfile?: boolean;
}

function createTriStateMockDb(states: readonly MockPlayerState[]): Database {
  const bySteam = new Map(states.map((s) => [s.steamId, s]));
  const now = new Date("2026-12-25T12:00:00Z");

  const fakePool = {
    query: async (
      queryConfig: string | { text: string; values?: unknown[]; rowMode?: string },
      values?: unknown[],
    ) => {
      const text =
        typeof queryConfig === "string" ? queryConfig : queryConfig.text;
      const params =
        typeof queryConfig === "string"
          ? (values ?? [])
          : (queryConfig.values ?? []);
      const isArrayMode =
        typeof queryConfig !== "string" && queryConfig.rowMode === "array";
      const normalized = text.toLowerCase();

      const paramSteamIds = params.filter(
        (v): v is string => typeof v === "string" && bySteam.has(v),
      );
      const matchingStates =
        paramSteamIds.length > 0
          ? paramSteamIds
              .map((id) => bySteam.get(id))
              .filter((s): s is MockPlayerState => Boolean(s))
          : states;

      if (normalized.includes('from "slur_rules"')) {
        return { rows: [] };
      }
      if (normalized.includes('from "slur_allowlist"')) {
        return { rows: [] };
      }
      if (normalized.includes('from "player_moderation"')) {
        const rows = matchingStates
          .filter((s) => s.obscureName)
          .map((s) =>
            isArrayMode
              ? [s.steamId, true, false, false, null]
              : {
                  steamId: s.steamId,
                  obscureName: true,
                  lockSocials: false,
                  lockProfile: false,
                  displayNameOverride: null,
                },
          );
        return { rows };
      }
      if (normalized.includes('from "player_bans"')) {
        const rows = matchingStates
          .filter((s) => s.hideProfile)
          .map((s) =>
            isArrayMode
              ? [s.steamId, true, null]
              : { steamId: s.steamId, hideProfile: true, expiresAt: null },
          );
        return { rows };
      }
      if (normalized.includes('from "player_profiles"')) {
        const rows = matchingStates
          .filter((s) => s.hasProfileRow)
          .map((s) =>
            isArrayMode
              ? [
                  s.steamId,
                  s.profileCountryCode ?? null,
                  Boolean(s.countryCodeOverridden),
                  null,
                  null,
                  null,
                  null,
                  null,
                ]
              : {
                  steamId: s.steamId,
                  countryCode: s.profileCountryCode ?? null,
                  countryCodeOverridden: Boolean(s.countryCodeOverridden),
                  preferredNameRaw: null,
                  preferredNameClean: null,
                  twitchHandle: null,
                  youtubeUrl: null,
                  defaultRegion: null,
                },
          );
        return { rows };
      }
      if (normalized.includes('from "players"')) {
        // Detect select column shape from SQL
        if (
          normalized.includes('"latest_name"') &&
          normalized.includes('"country_code"') &&
          normalized.includes('"first_seen_at"')
        ) {
          // Full select * from players (getPlayerProfile)
          const rows = matchingStates.map((s) =>
            isArrayMode
              ? [
                  s.steamId,
                  s.latestName,
                  s.latestNameRaw,
                  s.steamCountryCode,
                  null,
                  now,
                  null,
                  now,
                  now,
                ]
              : {
                  steamId: s.steamId,
                  latestName: s.latestName,
                  latestNameRaw: s.latestNameRaw,
                  countryCode: s.steamCountryCode,
                  steamAvatarHash: null,
                  steamCountrySyncedAt: now,
                  featuredAchievementId: null,
                  firstSeenAt: now,
                  lastSeenAt: now,
                },
          );
          return { rows };
        }
        if (
          normalized.includes('"latest_name"') &&
          normalized.includes('"country_code"')
        ) {
          // competitions.ts fetchPlayerNamesMap
          const rows = matchingStates.map((s) =>
            isArrayMode
              ? [
                  s.steamId,
                  s.latestName,
                  s.latestNameRaw,
                  s.steamCountryCode,
                  null,
                ]
              : {
                  steamId: s.steamId,
                  latestName: s.latestName,
                  latestNameRaw: s.latestNameRaw,
                  countryCode: s.steamCountryCode,
                  steamAvatarHash: null,
                },
          );
          return { rows };
        }
        if (normalized.includes('"country_code"')) {
          // matches.ts playerMetaRows
          const rows = matchingStates.map((s) =>
            isArrayMode
              ? [s.steamId, s.steamCountryCode, null]
              : {
                  steamId: s.steamId,
                  countryCode: s.steamCountryCode,
                  steamAvatarHash: null,
                },
          );
          return { rows };
        }
      }
      if (normalized.includes('from "matches"') && normalized.includes('inner join "servers"')) {
        // getMatchDetail match row
        const row = [
          101,
          "match-uuid-101",
          "eu-west",
          "duel",
          "duel",
          "wfdm1",
          "wfdm1",
          now,
          now,
          600,
          0,
          false,
          0,
          true,
          null,
          null,
          null,
          null,
          1,
          "eu-duel-1",
          "EU Duel 1",
          "127.0.0.1",
          44400,
          "eu-west",
        ];
        return { rows: isArrayMode ? [row] : [] };
      }
      if (normalized.includes('from "match_participants"')) {
        if (normalized.includes("select count(")) {
          return { rows: isArrayMode ? [[0]] : [{ total: 0 }] };
        }
        if (
          normalized.includes("coalesce(sum(") ||
          normalized.includes('inner join "matches"')
        ) {
          return { rows: [] };
        }
        // getMatchDetail participants
        const rows = states.map((s, idx) =>
          isArrayMode
            ? [
                idx + 1,
                101,
                s.steamId,
                idx % 2,
                s.latestNameRaw,
                s.latestName,
                false,
                10 - idx,
                10 - idx,
                idx,
                0,
                1000,
                500,
                100,
                100,
                {},
                {},
              ]
            : {},
        );
        return { rows };
      }
      if (normalized.includes('from "competitions"')) {
        if (normalized.includes("select count(")) {
          return { rows: isArrayMode ? [[1]] : [{ total: 1 }] };
        }
        const [p1, p2, p3] = states;
        const row = [
          1,
          "test-cup",
          "cup",
          "Test Cup",
          null,
          "duel",
          "eu",
          ["eu-west"],
          ["wfdm1"],
          now,
          null,
          "completed",
          p1?.steamId ?? null,
          p2?.steamId ?? null,
          p3?.steamId ?? null,
          now,
          now,
        ];
        return { rows: isArrayMode ? [row] : [] };
      }

      return { rows: [] };
    },
  };

  return drizzle(fakePool as never) as unknown as Database;
}

describe("Steam default country flags tri-state parity across web queries", () => {
  const STEAM_AUTO = "76561198000001001";
  const STEAM_MANUAL = "76561198000001002";
  const STEAM_HIDDEN_OVERRIDE = "76561198000001003";
  const STEAM_PROFILE_HIDDEN = "76561198000001004";
  const STEAM_OBSCURED = "76561198000001005";

  const states: MockPlayerState[] = [
    {
      steamId: STEAM_AUTO,
      latestName: "AutoPlayer",
      latestNameRaw: "AutoPlayer",
      steamCountryCode: "SE",
      hasProfileRow: true,
      profileCountryCode: null,
      countryCodeOverridden: false,
    },
    {
      steamId: STEAM_MANUAL,
      latestName: "ManualPlayer",
      latestNameRaw: "ManualPlayer",
      steamCountryCode: "DE",
      hasProfileRow: true,
      profileCountryCode: "JP",
      countryCodeOverridden: true,
    },
    {
      steamId: STEAM_HIDDEN_OVERRIDE,
      latestName: "HiddenFlagPlayer",
      latestNameRaw: "HiddenFlagPlayer",
      steamCountryCode: "FR",
      hasProfileRow: true,
      profileCountryCode: null,
      countryCodeOverridden: true,
    },
    {
      steamId: STEAM_PROFILE_HIDDEN,
      latestName: "BannedHiddenPlayer",
      latestNameRaw: "BannedHiddenPlayer",
      steamCountryCode: "US",
      hasProfileRow: true,
      profileCountryCode: "CA",
      countryCodeOverridden: true,
      hideProfile: true,
    },
    {
      steamId: STEAM_OBSCURED,
      latestName: "ObscuredPlayer",
      latestNameRaw: "ObscuredPlayer",
      steamCountryCode: "GB",
      hasProfileRow: false,
      obscureName: true,
    },
  ];

  it("loads countryCodeOverridden in loadPublicModerationContext", async () => {
    const db = createTriStateMockDb(states);
    const modCtx = await loadPublicModerationContext(
      db,
      states.map((s) => s.steamId),
    );

    expect(modCtx.getProfile(STEAM_AUTO)).toMatchObject({
      countryCode: null,
      countryCodeOverridden: false,
    });
    expect(modCtx.getProfile(STEAM_MANUAL)).toMatchObject({
      countryCode: "JP",
      countryCodeOverridden: true,
    });
    expect(modCtx.getProfile(STEAM_HIDDEN_OVERRIDE)).toMatchObject({
      countryCode: null,
      countryCodeOverridden: true,
    });
    expect(modCtx.getProfile(STEAM_OBSCURED)).toBeNull();
  });

  it("resolves tri-state countryCode consistently in getPlayerProfile", async () => {
    const db = createTriStateMockDb(states);

    const autoProfile = await getPlayerProfile(db, STEAM_AUTO);
    expect(autoProfile?.player.countryCode).toBe("SE");
    expect(autoProfile?.player.firstSeenAt).toEqual(expect.any(Date));
    expect(autoProfile?.player.lastSeenAt).toEqual(expect.any(Date));

    const manualProfile = await getPlayerProfile(db, STEAM_MANUAL);
    expect(manualProfile?.player.countryCode).toBe("JP");

    const hiddenFlagProfile = await getPlayerProfile(db, STEAM_HIDDEN_OVERRIDE);
    expect(hiddenFlagProfile?.player.countryCode).toBeNull();

    // Active hideProfile ban returns null profile
    const bannedProfile = await getPlayerProfile(db, STEAM_PROFILE_HIDDEN);
    expect(bannedProfile).toBeNull();
  });

  it("resolves tri-state countryCode and suppresses profileHidden in getMatchDetail", async () => {
    const db = createTriStateMockDb(states);
    const detail = await getMatchDetail(db, 101);
    expect(detail).not.toBeNull();

    const byName = new Map(
      detail!.participants.map((p) => [p.nameClean, p]),
    );
    expect(byName.get("AutoPlayer")?.countryCode).toBe("SE");
    expect(byName.get("ManualPlayer")?.countryCode).toBe("JP");
    expect(byName.get("HiddenFlagPlayer")?.countryCode).toBeNull();

    const hiddenParticipant = detail!.participants.find((p) => p.profileHidden);
    expect(hiddenParticipant).toBeDefined();
    expect(hiddenParticipant?.steamId).toBeNull();
    expect(hiddenParticipant?.countryCode).toBeNull();
  });

  it("resolves tri-state countryCode and suppresses hidden/obscured identities in competitions", async () => {
    const db = createTriStateMockDb(states);
    const list = await listPublicCompetitions(db, { page: 1, limit: 10 });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.winner?.countryCode).toBe("SE");
    expect(list.items[0]?.runnerUp?.countryCode).toBe("JP");
    expect(list.items[0]?.thirdPlace?.countryCode).toBeNull();

    // Verify profileHidden and obscureName suppress Steam fallback in competitions
    const dbSuppressed = createTriStateMockDb([
      states[3]!, // STEAM_PROFILE_HIDDEN
      states[4]!, // STEAM_OBSCURED
      states[0]!, // STEAM_AUTO
    ]);
    const listSuppressed = await listPublicCompetitions(dbSuppressed, {
      page: 1,
      limit: 10,
    });
    expect(listSuppressed.items[0]?.winner?.countryCode).toBeNull();
    expect(listSuppressed.items[0]?.runnerUp?.countryCode).toBeNull();
    expect(listSuppressed.items[0]?.thirdPlace?.countryCode).toBe("SE");
  });
});
