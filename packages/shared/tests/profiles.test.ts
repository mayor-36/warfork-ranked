import { describe, expect, it } from "vitest";
import {
  adminProfileClearSchema,
  adminProfileLocksSchema,
  buildSteamAvatarUrl,
  buildTwitchUrl,
  buildYoutubeUrl,
  COUNTRY_CODES,
  COUNTRY_HIDE_VALUE,
  countVisibleGraphemes,
  DISCORD_LINK_ALPHABET,
  extractYoutubeSlurCheckText,
  generateDiscordLinkCode,
  getCountryName,
  hashDiscordLinkCode,
  isReservedPreferredName,
  isValidCountryCode,
  matchReviewFlagCreateSchema,
  matchReviewFlagTriageSchema,
  normalizeCountryCode,
  normalizeDiscordLinkCode,
  normalizeNameForComparison,
  normalizeSteamAvatarHash,
  normalizeTwitchInput,
  normalizeYoutubeInput,
  playerProfileUpdateSchema,
  REDACTED_NAME,
  resolveEffectiveCountryCode,
  resolvePublicPlayerName,
  STEAM_AVATAR_CDN_ORIGIN,
  steamPlayerSummariesResponseSchema,
  steamPlayerSummarySchema,
  type SlurRuleLike,
} from "../src/index.js";

describe("Steam avatar hash normalization & CDN URLs", () => {
  it("normalizes valid 40-char hex hashes, extracts from CDN URLs, and builds strict URLs", () => {
    const hash = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    expect(STEAM_AVATAR_CDN_ORIGIN).toBe("https://avatars.steamstatic.com");
    expect(normalizeSteamAvatarHash(hash.toUpperCase())).toBe(hash);
    expect(
      normalizeSteamAvatarHash(
        null,
        `https://avatars.steamstatic.com/${hash}_full.jpg`,
      ),
    ).toBe(hash);
    expect(
      normalizeSteamAvatarHash(
        "not-a-hash",
        `https://avatars.akamai.steamstatic.com/${hash}_medium.jpg`,
      ),
    ).toBe(hash);
    expect(normalizeSteamAvatarHash("short")).toBeNull();
    expect(normalizeSteamAvatarHash(null, "https://evil.example/avatar.jpg")).toBeNull();

    expect(buildSteamAvatarUrl(hash, "sm")).toBe(
      `https://avatars.steamstatic.com/${hash}.jpg`,
    );
    expect(buildSteamAvatarUrl(hash, "md")).toBe(
      `https://avatars.steamstatic.com/${hash}_medium.jpg`,
    );
    expect(buildSteamAvatarUrl(hash, "lg")).toBe(
      `https://avatars.steamstatic.com/${hash}_full.jpg`,
    );
    expect(buildSteamAvatarUrl("invalid")).toBeNull();
  });
});

describe("ISO 3166-1 alpha-2 country catalog", () => {
  it("validates and normalizes known country codes and rejects invalid ones", () => {
    expect(COUNTRY_CODES.length).toBeGreaterThanOrEqual(240);
    expect(isValidCountryCode("US")).toBe(true);
    expect(isValidCountryCode("us")).toBe(false);
    expect(normalizeCountryCode(" us ")).toBe("US");
    expect(normalizeCountryCode("de")).toBe("DE");
    expect(getCountryName("gb")).toBe("United Kingdom");

    expect(isValidCountryCode("XX")).toBe(false);
    expect(normalizeCountryCode("XX")).toBeNull();
    expect(normalizeCountryCode("USA")).toBeNull();
    expect(normalizeCountryCode("12")).toBeNull();
    expect(normalizeCountryCode("")).toBeNull();
    expect(normalizeCountryCode(null)).toBeNull();
  });

  it("resolves tri-state effective country code with manual override, explicit hide, and Steam fallback", () => {
    expect(COUNTRY_HIDE_VALUE).toBe("NONE");

    // Manual country beats Steam regardless of override flag (backwards-compatible with pre-existing rows)
    expect(resolveEffectiveCountryCode("JP", true, "US")).toBe("JP");
    expect(resolveEffectiveCountryCode("jp", false, "US")).toBe("JP");
    expect(resolveEffectiveCountryCode(" de ", null, "US")).toBe("DE");
    expect(resolveEffectiveCountryCode("FR", true, null)).toBe("FR");

    // Overridden + null/empty hides Steam default flag
    expect(resolveEffectiveCountryCode(null, true, "US")).toBeNull();
    expect(resolveEffectiveCountryCode(undefined, true, "DE")).toBeNull();
    expect(resolveEffectiveCountryCode("", true, "GB")).toBeNull();

    // Not overridden + null falls back to Steam default flag
    expect(resolveEffectiveCountryCode(null, false, "US")).toBe("US");
    expect(resolveEffectiveCountryCode(null, undefined, "de")).toBe("DE");
    expect(resolveEffectiveCountryCode(undefined, null, " gb ")).toBe("GB");
    expect(resolveEffectiveCountryCode("", false, "SE")).toBe("SE");
    expect(resolveEffectiveCountryCode(null, false, null)).toBeNull();

    // Invalid codes are rejected/normalized to null
    expect(resolveEffectiveCountryCode("ZZ", false, "US")).toBe("US");
    expect(resolveEffectiveCountryCode("ZZ", true, "US")).toBeNull();
    expect(resolveEffectiveCountryCode(null, false, "XK")).toBeNull();
    expect(resolveEffectiveCountryCode(null, false, "USA")).toBeNull();
  });
});

describe("Twitch & YouTube canonicalizers", () => {
  it("normalizes valid Twitch handles and URLs and rejects malicious or malformed inputs", () => {
    expect(normalizeTwitchInput("")).toBeNull();
    expect(normalizeTwitchInput("   ")).toBeNull();
    expect(normalizeTwitchInput(null)).toBeNull();

    expect(normalizeTwitchInput("Warfork_Pro")).toBe("warfork_pro");
    expect(normalizeTwitchInput("https://twitch.tv/Warfork_Pro")).toBe(
      "warfork_pro",
    );
    expect(normalizeTwitchInput("https://www.twitch.tv/Warfork_Pro/")).toBe(
      "warfork_pro",
    );
    expect(normalizeTwitchInput("https://m.twitch.tv/abc_123")).toBe("abc_123");
    expect(buildTwitchUrl("warfork_pro")).toBe(
      "https://www.twitch.tv/warfork_pro",
    );

    // Rejections
    expect(() => normalizeTwitchInput("ab")).toThrow();
    expect(() => normalizeTwitchInput("a".repeat(26))).toThrow();
    expect(() => normalizeTwitchInput("bad-handle")).toThrow();
    expect(() => normalizeTwitchInput("https://twitch.tv/foo/videos")).toThrow();
    expect(() => normalizeTwitchInput("https://twitch.tv/foo?ref=1")).toThrow();
    expect(() => normalizeTwitchInput("https://twitch.tv/foo?")).toThrow();
    expect(() => normalizeTwitchInput("https://twitch.tv/foo#top")).toThrow();
    expect(() => normalizeTwitchInput("https://evil-twitch.tv/foo")).toThrow();
    expect(() => normalizeTwitchInput("https://example.com/foo")).toThrow();
    expect(() => normalizeTwitchInput("javascript:alert(1)")).toThrow();
    expect(() => normalizeTwitchInput("ftp://twitch.tv/foo")).toThrow();
    expect(() =>
      normalizeTwitchInput("https://user:pass@twitch.tv/foo"),
    ).toThrow();
    expect(() => normalizeTwitchInput("https://twitch.tv:8080/foo")).toThrow();
  });

  it("normalizes valid YouTube handles and channel URLs and rejects non-channel or foreign URLs", () => {
    expect(normalizeYoutubeInput("")).toBeNull();
    expect(normalizeYoutubeInput("   ")).toBeNull();
    expect(normalizeYoutubeInput(null)).toBeNull();

    expect(normalizeYoutubeInput("@WarforkDuel")).toBe(
      "https://www.youtube.com/@WarforkDuel",
    );
    expect(normalizeYoutubeInput("https://youtube.com/@WarforkDuel/")).toBe(
      "https://www.youtube.com/@WarforkDuel",
    );
    expect(
      normalizeYoutubeInput(
        "https://www.youtube.com/channel/UC1234567890abcdefghijkl",
      ),
    ).toBe("https://www.youtube.com/channel/UC1234567890abcdefghijkl");
    expect(normalizeYoutubeInput("https://m.youtube.com/c/WarforkTV")).toBe(
      "https://www.youtube.com/c/WarforkTV",
    );
    expect(normalizeYoutubeInput("https://www.youtube.com/user/QuakeVet")).toBe(
      "https://www.youtube.com/user/QuakeVet",
    );
    expect(
      extractYoutubeSlurCheckText("https://www.youtube.com/@WarforkDuel"),
    ).toBe("WarforkDuel");

    // Rejections
    expect(() => normalizeYoutubeInput("https://youtu.be/dQw4w9WgXcQ")).toThrow();
    expect(() =>
      normalizeYoutubeInput("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    ).toThrow();
    expect(() =>
      normalizeYoutubeInput("https://www.youtube.com/@WarforkDuel?sub=1"),
    ).toThrow();
    expect(() =>
      normalizeYoutubeInput("https://www.youtube.com/@WarforkDuel#bio"),
    ).toThrow();
    expect(() =>
      normalizeYoutubeInput("https://www.youtube.com/shorts/abc123"),
    ).toThrow();
    expect(() => normalizeYoutubeInput("https://evil.com/@WarforkDuel")).toThrow();
    expect(() => normalizeYoutubeInput("javascript:alert(1)")).toThrow();
    expect(() => normalizeYoutubeInput("plainhandle")).toThrow();

    expect(buildYoutubeUrl("https://www.youtube.com/@WarforkDuel")).toBe(
      "https://www.youtube.com/@WarforkDuel",
    );
    expect(buildYoutubeUrl("javascript:alert(1)")).toBeNull();
    expect(buildYoutubeUrl("https://evil.com/@WarforkDuel")).toBeNull();
    expect(buildYoutubeUrl("https://www.youtube.com/@WarforkDuel?sub=1")).toBeNull();
    expect(buildYoutubeUrl(null)).toBeNull();
  });
});

describe("playerProfileUpdateSchema & preferred display name validation", () => {
  it("accepts valid color-coded names and profile fields", () => {
    const parsed = playerProfileUpdateSchema.parse({
      countryCode: "us",
      preferredNameRaw: "^1War^4Fork^7Player",
      twitchInput: "https://twitch.tv/MyChannel",
      youtubeInput: "@MyChannel",
      defaultRegion: "eu-west",
    });

    expect(parsed.countryCode).toBe("US");
    expect(parsed.countryCodeOverridden).toBe(true);
    expect(parsed.preferredNameRaw).toBe("^1War^4Fork^7Player");
    expect(parsed.preferredNameClean).toBe("WarForkPlayer");
    expect(parsed.twitchHandle).toBe("mychannel");
    expect(parsed.youtubeUrl).toBe("https://www.youtube.com/@MyChannel");
    expect(parsed.defaultRegion).toBe("eu-west");
  });

  it("rejects empty visible names, overly long names, control/bidi chars, and disabled regions", () => {
    // Color-only string has 0 visible chars
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "^1^2   " }),
    ).toThrow();

    // > 32 visible characters
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "a".repeat(33) }),
    ).toThrow();

    // > 64 raw characters
    expect(() =>
      playerProfileUpdateSchema.parse({
        preferredNameRaw: "^1a".repeat(22), // 66 raw chars, 22 visible
      }),
    ).toThrow();

    // Disallowed control / zero-width / bidi characters
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "Bad\u0000Name" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "Bad\u200bName" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "Bad\u202eName" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "Bad\ufeffName" }),
    ).toThrow();

    // Disabled / unknown region
    expect(() =>
      playerProfileUpdateSchema.parse({ defaultRegion: "na-west" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ countryCode: "ZZ" }),
    ).toThrow();
  });

  it("parses tri-state countryCode values (Auto, Hide, Manual) and rejects invalid codes", () => {
    // Auto (Steam default): empty string, whitespace, null, undefined
    for (const countryCode of ["", "   ", null, undefined]) {
      const parsed = playerProfileUpdateSchema.parse({ countryCode });
      expect(parsed.countryCode).toBeNull();
      expect(parsed.countryCodeOverridden).toBe(false);
    }

    // Explicit hide: "NONE" / "none" (case-insensitive, trimmed)
    for (const countryCode of [COUNTRY_HIDE_VALUE, "none", " None "]) {
      const parsed = playerProfileUpdateSchema.parse({ countryCode });
      expect(parsed.countryCode).toBeNull();
      expect(parsed.countryCodeOverridden).toBe(true);
    }

    // Manual ISO country code
    const manual = playerProfileUpdateSchema.parse({ countryCode: " de " });
    expect(manual.countryCode).toBe("DE");
    expect(manual.countryCodeOverridden).toBe(true);

    // Invalid codes rejected with specific path and message
    for (const bad of ["ZZ", "XX", "USA", "NONE2"]) {
      const result = playerProfileUpdateSchema.safeParse({ countryCode: bad });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual(["countryCode"]);
        expect(result.error.issues[0]?.message).toBe(
          "Select a valid ISO country code.",
        );
      }
    }
  });

  it("blocks invisible fillers, Zalgo text, line separators, reserved names, and counts graphemes (M1)", () => {
    // Invisible fillers & soft hyphen
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "\u3164\u3164\u3164" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "\uffa0" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "\u00ad\u00ad" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "\u115f\u1160" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "\u2800\u2800" }),
    ).toThrow();

    // Line/paragraph separator & non-ASCII spaces
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "x\u2028y" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "x\u2029y" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "a\u00a0b" }),
    ).toThrow();

    // Zalgo & leading combining marks
    expect(() =>
      playerProfileUpdateSchema.parse({
        preferredNameRaw: "a" + "\u0301".repeat(30),
      }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "\u0301abc" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "^1\u0301abc" }),
    ).toThrow();

    // Reserved names
    expect(isReservedPreferredName("[Redacted]")).toBe(true);
    expect(isReservedPreferredName("  [REDACTED]  ")).toBe(true);
    expect(isReservedPreferredName("Admin")).toBe(true);
    expect(isReservedPreferredName("Moderator")).toBe(true);
    expect(isReservedPreferredName("badminton")).toBe(false);
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "[Redacted]" }),
    ).toThrow();
    expect(() =>
      playerProfileUpdateSchema.parse({ preferredNameRaw: "^1[Redacted]" }),
    ).toThrow();

    // Legitimate accented / Vietnamese characters & grapheme counting
    const accented = playerProfileUpdateSchema.parse({
      preferredNameRaw: "Café Việt",
    });
    expect(accented.preferredNameClean).toBe("Café Việt");
    expect(countVisibleGraphemes("e\u0301")).toBe(1);
    expect(normalizeNameForComparison("^1Ｒａｐｈａ")).toBe("rapha");
  });
});

describe("resolvePublicPlayerName precedence", () => {
  const rules: SlurRuleLike[] = [
    { id: 1, normalizedTerm: "badword", matchMode: "substring" },
  ];

  it("enforces obscure_name > clean preferred_name > latest_name > [Redacted]", () => {
    // 1. obscure_name always wins over preferred_name and latest_name
    expect(
      resolvePublicPlayerName({
        rawName: "IngestedName",
        preferredNameRaw: "^2Preferred",
        moderation: { obscureName: true, displayNameOverride: "Player 1" },
        slurRules: rules,
      }),
    ).toEqual({
      nameRaw: "Player 1",
      nameClean: "Player 1",
      isObscured: true,
      isSlurRedacted: false,
    });

    // 2. Clean preferred_name overrides ingested name
    expect(
      resolvePublicPlayerName({
        rawName: "IngestedName",
        preferredNameRaw: "^2Preferred",
        slurRules: rules,
      }),
    ).toEqual({
      nameRaw: "^2Preferred",
      nameClean: "Preferred",
      isObscured: false,
      isSlurRedacted: false,
    });

    // 3. Preferred name later caught by a slur rule falls back to clean ingested name
    expect(
      resolvePublicPlayerName({
        rawName: "CleanIngested",
        preferredNameRaw: "^1badword",
        slurRules: rules,
      }),
    ).toEqual({
      nameRaw: "CleanIngested",
      nameClean: "CleanIngested",
      isObscured: false,
      isSlurRedacted: false,
    });

    // 4. Both preferred and ingested match slur rule -> [Redacted]
    expect(
      resolvePublicPlayerName({
        rawName: "badword_old",
        preferredNameRaw: "badword_new",
        slurRules: rules,
      }),
    ).toEqual({
      nameRaw: REDACTED_NAME,
      nameClean: REDACTED_NAME,
      isObscured: false,
      isSlurRedacted: true,
    });

    // 5. Omitting preferredNameRaw preserves match-time in-game name
    expect(
      resolvePublicPlayerName({
        rawName: "^3MatchTime",
        slurRules: rules,
      }),
    ).toEqual({
      nameRaw: "^3MatchTime",
      nameClean: "MatchTime",
      isObscured: false,
      isSlurRedacted: false,
    });
  });
});

describe("Discord link verification codes", () => {
  it("generates unambiguous WFR-XXXX-XXXX codes, normalizes flexibly, and hashes deterministically", () => {
    for (let i = 0; i < 25; i++) {
      const code = generateDiscordLinkCode();
      expect(code).toMatch(/^WFR-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const payload = code.slice(4).replace("-", "");
      for (const ch of payload) {
        expect(DISCORD_LINK_ALPHABET.includes(ch)).toBe(true);
      }
      expect(payload).not.toMatch(/[0O1I]/);
    }

    expect(normalizeDiscordLinkCode("wfr-abcd-ef23")).toBe("WFR-ABCD-EF23");
    expect(normalizeDiscordLinkCode("  wfr abcd ef23  ")).toBe("WFR-ABCD-EF23");
    expect(normalizeDiscordLinkCode("ABCDEF23")).toBe("WFR-ABCD-EF23");

    expect(normalizeDiscordLinkCode("WFR-ABCD-EF01")).toBeNull(); // 0 and 1 forbidden
    expect(normalizeDiscordLinkCode("WFR-ABCD-EFOI")).toBeNull(); // O and I forbidden
    expect(normalizeDiscordLinkCode("WFR-ABC")).toBeNull();
    expect(normalizeDiscordLinkCode("")).toBeNull();

    const h1 = hashDiscordLinkCode("WFR-ABCD-EF23");
    const h2 = hashDiscordLinkCode("wfr abcd ef23");
    const h3 = hashDiscordLinkCode("abcdef23");
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).toBe(h3);
    expect(() => hashDiscordLinkCode("INVALID")).toThrow();
  });
});

describe("Match review flag schemas", () => {
  it("validates flag creation and triage inputs", () => {
    expect(
      matchReviewFlagCreateSchema.parse({
        reason: "suspected_cheating",
        details: "  Suspicious rail shots at 04:12  ",
      }),
    ).toEqual({
      reason: "suspected_cheating",
      details: "Suspicious rail shots at 04:12",
    });

    expect(() =>
      matchReviewFlagCreateSchema.parse({
        reason: "not_a_reason",
      }),
    ).toThrow();

    expect(() =>
      matchReviewFlagCreateSchema.parse({
        reason: "other",
        details: "x".repeat(501),
      }),
    ).toThrow();

    expect(
      matchReviewFlagTriageSchema.parse({
        action: "void_and_resolve",
        resolutionNote: "Confirmed aimbot in demo.",
      }),
    ).toEqual({
      action: "void_and_resolve",
      resolutionNote: "Confirmed aimbot in demo.",
      triggerRecalculate: false,
    });

    expect(() =>
      matchReviewFlagTriageSchema.parse({
        action: "delete_all",
      }),
    ).toThrow();

    // L8: bidi controls rejected in details & resolutionNote, multiline newlines allowed
    expect(
      matchReviewFlagCreateSchema.parse({
        reason: "other",
        details: "Line 1\nLine 2",
      }).details,
    ).toBe("Line 1\nLine 2");

    expect(() =>
      matchReviewFlagCreateSchema.parse({
        reason: "other",
        details: "Spoofed \u202e text",
      }),
    ).toThrow();

    expect(() =>
      matchReviewFlagTriageSchema.parse({
        action: "resolve",
        resolutionNote: "Spoofed \u2066 note",
      }),
    ).toThrow();

    // M4: adminProfileClearSchema with locks & adminProfileLocksSchema
    expect(
      adminProfileClearSchema.parse({
        steamId: "76561198000000001",
        lockSocials: true,
      }).lockSocials,
    ).toBe(true);

    expect(
      adminProfileLocksSchema.parse({
        steamId: "76561198000000001",
        lockSocials: true,
        lockProfile: false,
        note: "Repeated abusive links",
      }),
    ).toEqual({
      steamId: "76561198000000001",
      lockSocials: true,
      lockProfile: false,
      note: "Repeated abusive links",
    });
  });
});

describe("Steam GetPlayerSummaries response schemas", () => {
  it("parses valid Steam player summaries with optional fields", () => {
    const parsed = steamPlayerSummariesResponseSchema.parse({
      response: {
        players: [
          {
            steamid: "76561198000000001",
            communityvisibilitystate: 3,
            loccountrycode: "DE",
            personaname: "SteamPlayerOne",
            ignoredextrafield: "should-be-stripped",
          },
          {
            steamid: "76561198000000002",
            communityvisibilitystate: 1,
          },
          {
            steamid: "76561198000000003",
          },
        ],
      },
    });

    expect(parsed.response.players).toEqual([
      {
        steamid: "76561198000000001",
        communityvisibilitystate: 3,
        loccountrycode: "DE",
        personaname: "SteamPlayerOne",
      },
      {
        steamid: "76561198000000002",
        communityvisibilitystate: 1,
      },
      {
        steamid: "76561198000000003",
      },
    ]);

    expect(
      steamPlayerSummariesResponseSchema.parse({ response: { players: [] } }),
    ).toEqual({ response: { players: [] } });

    expect(
      steamPlayerSummarySchema.parse({
        steamid: "76561198000000001",
        loccountrycode: "US",
      }),
    ).toEqual({
      steamid: "76561198000000001",
      loccountrycode: "US",
    });
  });

  it("rejects malformed Steam GetPlayerSummaries payloads", () => {
    expect(() => steamPlayerSummariesResponseSchema.parse({})).toThrow();
    expect(() =>
      steamPlayerSummariesResponseSchema.parse({ response: {} }),
    ).toThrow();
    expect(() =>
      steamPlayerSummariesResponseSchema.parse({
        response: { players: [{ loccountrycode: "US" }] },
      }),
    ).toThrow();
    expect(() =>
      steamPlayerSummariesResponseSchema.parse({
        response: {
          players: [
            { steamid: "76561198000000001", communityvisibilitystate: 3.5 },
          ],
        },
      }),
    ).toThrow();
  });
});
