import { describe, expect, it } from "vitest";
import {
  botInternalCommunityProbeSchema,
  botInternalProvisionSchema,
  botInternalRerollSchema,
  escapeDiscordMarkdown,
  formatRatingBadge,
  formatRatingDelta,
  getPickupQueueConfig,
  isPublicIpv4Address,
  isUnrankedGametype,
  parseQueueSpec,
  pickupCommunityServerUpsertSchema,
  pickupMappoolUpsertSchema,
  queueInputNeedsDefaultRegion,
  RESERVED_MAPPOOL_SLUGS,
  sanitizeEchoInput,
  sanitizeRconAnnouncementName,
} from "../src/index.js";

describe("Pickup validation schemas", () => {
  it("validates and normalizes pickupMappoolUpsertSchema with deduplication", () => {
    const parsed = pickupMappoolUpsertSchema.parse({
      slug: "  WinterCup_2026 ",
      displayName: "  Winter Cup 2026  ",
      mapSlugs: ["WFDM12", "wfdm2", "wfdm12", " 36dm22 "],
    });

    expect(parsed).toEqual({
      slug: "wintercup_2026",
      displayName: "Winter Cup 2026",
      gametype: "duel",
      mapSlugs: ["wfdm12", "wfdm2", "36dm22"],
      isActive: true,
    });
  });

  it("rejects reserved mappool slugs, control chars, empty pools, and unknown keys", () => {
    for (const reserved of [
      ...RESERVED_MAPPOOL_SLUGS,
      "eu-west",
      "eu_west",
      "na-east",
      "na_east",
      "ctf",
      "tdm",
      "ca",
      "ffa",
      "bomb",
      "race",
      "duel",
    ]) {
      expect(
        pickupMappoolUpsertSchema.safeParse({
          slug: reserved,
          displayName: "Test",
          mapSlugs: ["wfdm12"],
        }).success,
      ).toBe(false);
    }

    expect(
      pickupMappoolUpsertSchema.safeParse({
        slug: "a",
        displayName: "Too short slug",
        mapSlugs: ["wfdm12"],
      }).success,
    ).toBe(false);

    expect(
      pickupMappoolUpsertSchema.safeParse({
        slug: "wintercup",
        displayName: "Bad\nName",
        mapSlugs: ["wfdm12"],
      }).success,
    ).toBe(false);

    expect(
      pickupMappoolUpsertSchema.safeParse({
        slug: "wintercup",
        displayName: "Empty",
        mapSlugs: [],
      }).success,
    ).toBe(false);

    expect(
      pickupMappoolUpsertSchema.safeParse({
        slug: "wintercup",
        displayName: "Extra",
        mapSlugs: ["wfdm12"],
        extraField: true,
      }).success,
    ).toBe(false);
  });

  it("validates botInternalProvisionSchema and botInternalRerollSchema strictly", () => {
    const prov = botInternalProvisionSchema.parse({
      pickupId: 42,
      region: "EU",
      mapSlug: "WFDM12",
      playerNames: ["Alice", "Bob"],
    });
    expect(prov).toEqual({
      pickupId: 42,
      region: "eu-west",
      mapSlug: "wfdm12",
      playerNames: ["Alice", "Bob"],
      reservedServerIds: [],
    });

    expect(
      botInternalProvisionSchema.safeParse({
        pickupId: 42,
        region: "eu-west",
        mapSlug: "wfdm12",
        playerNames: ["Alice", "Bob"],
        command: "kick",
      }).success,
    ).toBe(false);

    expect(
      botInternalProvisionSchema.safeParse({
        pickupId: 42,
        region: "mars",
        mapSlug: "wfdm12",
        playerNames: ["Alice", "Bob"],
      }).success,
    ).toBe(false);

    const reroll = botInternalRerollSchema.parse({
      pickupId: 42,
      serverId: 7,
      mapSlug: "wfdm2",
      playerNames: ["Alice", "Bob"],
    });
    expect(reroll).toEqual({
      pickupId: 42,
      serverId: 7,
      mapSlug: "wfdm2",
      playerNames: ["Alice", "Bob"],
    });
  });
});

describe("parseQueueSpec", () => {
  it("parses all standard duel, region, alias, and mappool syntaxes", () => {
    expect(parseQueueSpec("duel eu")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });
    expect(parseQueueSpec("duel eu wintercup")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: "wintercup" },
    });
    expect(parseQueueSpec("eu wintercup")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: "wintercup" },
    });
    expect(parseQueueSpec("eu")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });
    expect(parseQueueSpec("na")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "na-east", mappoolSlug: null },
    });
    expect(parseQueueSpec("na-east wintercup")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "na-east", mappoolSlug: "wintercup" },
    });
    expect(parseQueueSpec("duel")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "na-east", mappoolSlug: null },
    });
    expect(parseQueueSpec("")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "na-east", mappoolSlug: null },
    });
    expect(parseQueueSpec("wintercup", { playerDefaultRegion: "eu-west" })).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: "wintercup" },
    });
  });

  it("resolves omitted region in precedence order player -> server -> DEFAULT_REGION", () => {
    expect(
      parseQueueSpec("", {
        playerDefaultRegion: "eu-west",
        serverDefaultRegion: "na-east",
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });

    expect(
      parseQueueSpec("", {
        playerDefaultRegion: null,
        serverDefaultRegion: "eu-west",
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });

    expect(
      parseQueueSpec("", {
        playerDefaultRegion: "eu-east", // disabled
        serverDefaultRegion: "eu-west",
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });
  });

  it("prefers playerDefaultRegion > playerMostPlayedRegions > serverDefaultRegion > DEFAULT_REGION", () => {
    // Profile default overrides most-played region
    expect(
      parseQueueSpec("duel", {
        playerDefaultRegion: "na-east",
        playerMostPlayedRegions: ["eu-west"],
        serverDefaultRegion: "eu-west",
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "na-east", mappoolSlug: null },
    });

    // Most-played region used when profile default is absent (e.g. "+duel")
    expect(
      parseQueueSpec("duel", {
        playerDefaultRegion: null,
        playerMostPlayedRegions: ["eu-west", "na-east"],
        serverDefaultRegion: "na-east",
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });

    // Singular playerMostPlayedRegion also supported
    expect(
      parseQueueSpec("duel wintercup", {
        playerDefaultRegion: null,
        playerMostPlayedRegion: "eu-west",
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: "wintercup" },
    });

    // Skips disabled and disallowed most-played regions
    expect(
      parseQueueSpec("wintercup", {
        playerDefaultRegion: null,
        playerMostPlayedRegions: ["eu-east", "eu-west", "na-east"],
        allowedRegions: ["na-east"],
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "na-east", mappoolSlug: "wintercup" },
    });

    // Falls back to serverDefaultRegion then DEFAULT_REGION when no matches played
    expect(
      parseQueueSpec("", {
        playerDefaultRegion: null,
        playerMostPlayedRegions: [],
        serverDefaultRegion: "eu-west",
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });
  });

  it("detects when queue input needs default region resolution", () => {
    expect(queueInputNeedsDefaultRegion("")).toBe(true);
    expect(queueInputNeedsDefaultRegion("   ")).toBe(true);
    expect(queueInputNeedsDefaultRegion("duel")).toBe(true);
    expect(queueInputNeedsDefaultRegion("DUEL")).toBe(true);
    expect(queueInputNeedsDefaultRegion("wintercup")).toBe(true);
    expect(queueInputNeedsDefaultRegion("duel wintercup")).toBe(true);
    expect(queueInputNeedsDefaultRegion("default")).toBe(true);
    expect(queueInputNeedsDefaultRegion("duel default")).toBe(true);

    expect(queueInputNeedsDefaultRegion("eu")).toBe(false);
    expect(queueInputNeedsDefaultRegion("na-east")).toBe(false);
    expect(queueInputNeedsDefaultRegion("duel eu")).toBe(false);
    expect(queueInputNeedsDefaultRegion("na wintercup")).toBe(false);
    expect(queueInputNeedsDefaultRegion("duel eu wintercup")).toBe(false);
    expect(queueInputNeedsDefaultRegion("tdm")).toBe(false);
    expect(queueInputNeedsDefaultRegion("tdm eu wintercup")).toBe(false);
    expect(queueInputNeedsDefaultRegion("duel eu wintercup extra")).toBe(false);
    expect(queueInputNeedsDefaultRegion("all")).toBe(false);
  });

  it("enforces enabledRegions and channel allowedRegions", () => {
    const disabled = parseQueueSpec("eu-east");
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) {
      expect(disabled.code).toBe("region_not_enabled");
    }

    const disallowed = parseQueueSpec("na", { allowedRegions: ["eu-west"] });
    expect(disallowed.ok).toBe(false);
    if (!disallowed.ok) {
      expect(disallowed.code).toBe("region_not_allowed");
    }

    // Omitted region falls back to channel's allowed region
    expect(
      parseQueueSpec("", {
        playerDefaultRegion: "na-east",
        allowedRegions: ["eu-west"],
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });
  });

  it("rejects unsupported gametypes, invalid regions, reserved pools, and excess tokens", () => {
    const tdm = parseQueueSpec("tdm eu");
    expect(tdm.ok).toBe(false);
    if (!tdm.ok) expect(tdm.code).toBe("unsupported_gametype");

    const tdm3 = parseQueueSpec("ca eu wintercup");
    expect(tdm3.ok).toBe(false);
    if (!tdm3.ok) expect(tdm3.code).toBe("unsupported_gametype");

    const badRegion = parseQueueSpec("asia wintercup");
    expect(badRegion.ok).toBe(false);
    if (!badRegion.ok) expect(badRegion.code).toBe("invalid_region");

    const reservedPool = parseQueueSpec("eu all");
    expect(reservedPool.ok).toBe(false);
    if (!reservedPool.ok) expect(reservedPool.code).toBe("invalid_mappool_slug");

    expect(
      parseQueueSpec("default", { playerDefaultRegion: "eu-west" }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });

    expect(
      parseQueueSpec("duel default", { playerDefaultRegion: "na-east" }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "na-east", mappoolSlug: null },
    });

    expect(parseQueueSpec("eu default")).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });

    expect(
      parseQueueSpec("eu warfork-winter-duel-cup-2026-europe-edition"),
    ).toEqual({
      ok: true,
      spec: {
        gametype: "duel",
        region: "eu-west",
        mappoolSlug: "warfork-winter-duel-cup-2026-europe-edition",
      },
    });

    const tooMany = parseQueueSpec("duel eu wintercup extra");
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.code).toBe("too_many_arguments");
  });
});

describe("Pickup rating & text formatters", () => {
  it("formats rating badges and deltas", () => {
    expect(formatRatingBadge(1540, false)).toBe("1540");
    expect(formatRatingBadge(1480.4, true)).toBe("1480 (P)");
    expect(formatRatingBadge(null, false)).toBe("Unranked");
    expect(formatRatingBadge(undefined)).toBe("Unranked");
    expect(formatRatingBadge(Number.NaN)).toBe("Unranked");

    expect(formatRatingDelta(1540, 1562, 22)).toBe("1540 → 1562 (+22)");
    expect(formatRatingDelta(1540, 1522, -18)).toBe("1540 → 1522 (-18)");
    expect(formatRatingDelta(1500, 1500)).toBe("1500 → 1500 (+0)");
  });

  it("strips Warfork colors and escapes Discord markdown, links, mentions, headings, and list bullets (M2)", () => {
    expect(escapeDiscordMarkdown("^1*evil*_~`|>\\^7name")).toBe(
      "\\*evil\\*\\_\\~\\`\\|\\>\\\\name",
    );
    expect(escapeDiscordMarkdown("[Free Nitro](https://evil.example)")).toBe(
      "\\[Free Nitro\\]\\(https://evil.example\\)",
    );
    expect(escapeDiscordMarkdown("<@123456> <#999> @everyone # Big")).toBe(
      "\\<\\@123456\\> \\<\\#999\\> \\@everyone \\# Big",
    );
    expect(escapeDiscordMarkdown("- bullet\n- second")).toBe(
      "\\- bullet\n\\- second",
    );
    expect(escapeDiscordMarkdown("^2Normal Name")).toBe("Normal Name");
  });

  it("sanitizes echoed user input by stripping control chars, truncating, and escaping markdown (M3)", () => {
    expect(
      sanitizeEchoInput("[click](https://evil)\n@everyone", 20),
    ).toBe("\\[click\\]\\(https://evil…");
    expect(sanitizeEchoInput("  eu\t\r\nwest  ", 32)).toBe("eu west");
  });

  it("sanitizes player names for RCON say announcements", () => {
    expect(
      sanitizeRconAnnouncementName('^1Alice; quit\n$HOME "bad"'),
    ).toBe("Alice quitHOME bad");
    expect(
      sanitizeRconAnnouncementName("A".repeat(40)),
    ).toHaveLength(24);
    expect(sanitizeRconAnnouncementName(';;;$$$"""\r\n')).toBe("Player");
  });
});

describe("Phase 4B unranked pickup modes, parser & community server schemas", () => {
  it("returns accurate queue configs for duel, unranked-duel, and unranked-bomb", () => {
    expect(getPickupQueueConfig("duel")).toMatchObject({
      requiredPlayers: 2,
      teamCount: 2,
      playersPerTeam: 1,
      isRanked: true,
      requiresSteamLink: true,
      isRegionAgnostic: false,
      tracksMatches: true,
      supportsMappools: true,
    });
    expect(getPickupQueueConfig("unranked-duel")).toMatchObject({
      requiredPlayers: 2,
      teamCount: 2,
      playersPerTeam: 1,
      isRanked: false,
      requiresSteamLink: false,
      isRegionAgnostic: true,
      tracksMatches: false,
      supportsMappools: false,
    });
    expect(getPickupQueueConfig("unranked-bomb")).toMatchObject({
      requiredPlayers: 6,
      teamCount: 2,
      playersPerTeam: 3,
      isRanked: false,
      requiresSteamLink: false,
      isRegionAgnostic: true,
      tracksMatches: false,
      supportsMappools: false,
    });
    expect(isUnrankedGametype("duel")).toBe(false);
    expect(isUnrankedGametype("unranked-duel")).toBe(true);
    expect(isUnrankedGametype("unranked-bomb")).toBe(true);
  });

  it("parses all 3-mode aliases, single-mode channel defaults, and region-agnostic rules", () => {
    const allModes = ["duel", "unranked-duel", "unranked-bomb"] as const;

    for (const input of ["bomb", "ubomb", "unranked-bomb", "unranked_bomb", "unranked bomb"]) {
      expect(parseQueueSpec(input, { allowedGametypes: allModes })).toEqual({
        ok: true,
        spec: { gametype: "unranked-bomb", region: "any", mappoolSlug: null },
      });
    }
    for (const input of ["uduel", "unranked-duel", "unranked_duel", "unranked duel"]) {
      expect(parseQueueSpec(input, { allowedGametypes: allModes })).toEqual({
        ok: true,
        spec: { gametype: "unranked-duel", region: "any", mappoolSlug: null },
      });
    }
    for (const input of ["ranked", "rduel", "ranked-duel", "ranked_duel", "ranked duel"]) {
      expect(
        parseQueueSpec(`${input} eu`, { allowedGametypes: allModes }),
      ).toEqual({
        ok: true,
        spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
      });
    }

    expect(
      parseQueueSpec("", { allowedGametypes: ["unranked-bomb"] }),
    ).toEqual({
      ok: true,
      spec: { gametype: "unranked-bomb", region: "any", mappoolSlug: null },
    });
    expect(
      parseQueueSpec("", { allowedGametypes: ["unranked-duel"] }),
    ).toEqual({
      ok: true,
      spec: { gametype: "unranked-duel", region: "any", mappoolSlug: null },
    });

    expect(
      parseQueueSpec("", {
        allowedGametypes: allModes,
        playerDefaultRegion: "eu-west",
      }),
    ).toEqual({
      ok: true,
      spec: { gametype: "duel", region: "eu-west", mappoolSlug: null },
    });

    const notAllowed = parseQueueSpec("bomb", { allowedGametypes: ["duel"] });
    expect(notAllowed.ok).toBe(false);
    if (!notAllowed.ok) {
      expect(notAllowed.code).toBe("gametype_not_allowed");
    }

    const bombNa = parseQueueSpec("bomb na", { allowedGametypes: allModes });
    expect(bombNa.ok).toBe(false);
    if (!bombNa.ok) {
      expect(bombNa.code).toBe("region_not_allowed");
      expect(bombNa.error).toContain("region-agnostic");
    }

    const bombPool = parseQueueSpec("bomb wintercup", {
      allowedGametypes: allModes,
    });
    expect(bombPool.ok).toBe(false);
    if (!bombPool.ok) {
      expect(bombPool.code).toBe("mappool_not_supported");
    }

    expect(queueInputNeedsDefaultRegion("bomb", allModes)).toBe(false);
    expect(queueInputNeedsDefaultRegion("uduel", allModes)).toBe(false);
    expect(queueInputNeedsDefaultRegion("", ["unranked-bomb"])).toBe(false);
    expect(queueInputNeedsDefaultRegion("", ["unranked-duel"])).toBe(false);
    expect(queueInputNeedsDefaultRegion("", allModes)).toBe(true);
    expect(queueInputNeedsDefaultRegion("ranked duel", allModes)).toBe(true);
    expect(queueInputNeedsDefaultRegion("ranked duel eu", allModes)).toBe(false);
  });

  it("validates public IPv4 addresses, ports, and safe passwords for community servers", () => {
    // All 7 seeded community servers must pass
    for (const ip of [
      "5.78.129.42",
      "216.14.112.200",
      "5.161.254.251",
      "192.155.95.81",
      "23.92.20.245",
      "188.245.187.0",
      "5.223.52.165",
    ]) {
      expect(isPublicIpv4Address(ip)).toBe(true);
    }

    // Private, loopback, link-local, CGNAT, RFC 6890 special-purpose, multicast, reserved, hostnames, IPv6
    for (const badIp of [
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "127.0.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "0.0.0.0",
      "010.1.2.3",
      "example.com",
      "::1",
    ]) {
      expect(isPublicIpv4Address(badIp)).toBe(false);
    }

    const valid = pickupCommunityServerUpsertSchema.safeParse({
      gametype: "unranked-bomb",
      host: "5.78.129.42",
      udpPort: 44405,
      locationLabel: "US West",
      password: "itkpickup",
      sortOrder: 1,
    });
    expect(valid.success).toBe(true);

    expect(
      pickupCommunityServerUpsertSchema.safeParse({
        gametype: "unranked-bomb",
        host: "192.168.1.10",
        udpPort: 44405,
        locationLabel: "LAN",
      }).success,
    ).toBe(false);
    expect(
      pickupCommunityServerUpsertSchema.safeParse({
        gametype: "unranked-duel",
        host: "5.78.129.42",
        udpPort: 80,
        locationLabel: "US West",
      }).success,
    ).toBe(false);
    for (const badPw of [
      "bad;quit",
      "bad`tick",
      "bad'quote",
      "bad<tag>",
      "bad%20pw",
      "has space",
    ]) {
      expect(
        pickupCommunityServerUpsertSchema.safeParse({
          gametype: "unranked-duel",
          host: "5.78.129.42",
          udpPort: 44405,
          locationLabel: "US West",
          password: badPw,
        }).success,
      ).toBe(false);
    }

    expect(
      botInternalCommunityProbeSchema.safeParse({ gametype: "unranked-bomb" })
        .success,
    ).toBe(true);
    expect(
      botInternalCommunityProbeSchema.safeParse({
        gametype: "unranked-bomb",
        host: "127.0.0.1",
      }).success,
    ).toBe(false);
  });
});
