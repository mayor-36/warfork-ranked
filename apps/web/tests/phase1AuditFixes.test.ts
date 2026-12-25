import { describe, expect, it } from "vitest";
import {
  formatUnrankedReason,
  MIN_SEARCH_QUERY_LENGTH,
} from "../src/lib/format.js";
import { extractClientIp } from "../src/lib/rateLimit.js";
import {
  isMatchDemoDownloadPath,
  selectRateLimiterBucket,
} from "../src/lib/requestGuards.js";
import {
  clearLeaderboardCache,
  getLeaderboard,
} from "../src/lib/queries/leaderboard.js";
import { getMatches } from "../src/lib/queries/matches.js";
import type { Database } from "@warfork-ranked/db";

describe("Phase 1 audit web fixes (M7, M10, M11, M12, M13)", () => {
  it("formats new M7 unranked reasons cleanly", () => {
    expect(formatUnrankedReason("invalid_team_index")).toBe("Invalid teams");
    expect(formatUnrankedReason("invalid_forfeit")).toBe("Invalid forfeit");
  });

  it("extracts client IP safely with and without CF-Connecting-IP (M10)", () => {
    const withCf = new Request("https://warforkranked.com/leaderboard", {
      headers: {
        "cf-connecting-ip": "198.51.100.42",
        "x-forwarded-for": "203.0.113.10",
      },
    });
    expect(extractClientIp(withCf, "172.18.0.5", true)).toBe("198.51.100.42");
    expect(extractClientIp(withCf, "203.0.113.10", false)).toBe("203.0.113.10");

    // When Caddy strips CF-Connecting-IP for a non-Cloudflare peer and Astro resolves
    // clientAddress from X-Forwarded-For via security.allowedDomains:
    const strippedCf = new Request("https://warforkranked.com/leaderboard", {
      headers: {
        "x-forwarded-for": "203.0.113.99",
      },
    });
    expect(extractClientIp(strippedCf, "203.0.113.99", true)).toBe("203.0.113.99");
  });

  it("short-circuits 1-character search queries in getLeaderboard and getMatches without hitting DB (M11, M12)", async () => {
    clearLeaderboardCache();
    expect(MIN_SEARCH_QUERY_LENGTH).toBe(2);

    const throwingDb = {
      select: () => {
        throw new Error("DB should not be queried for queries shorter than MIN_SEARCH_QUERY_LENGTH");
      },
    } as unknown as Database;

    const lb = await getLeaderboard(throwingDb, { region: "eu-west", q: "a" });
    expect(lb.items).toEqual([]);
    expect(lb.total).toBe(0);
    expect(lb.q).toBe("a");

    const matchesRes = await getMatches(throwingDb, { player: "x" });
    expect(matchesRes.items).toEqual([]);
    expect(matchesRes.total).toBe(0);
    expect(matchesRes.player).toBe("x");
  });

  it("routes /matches/:id/demo to the dedicated demoDownload rate-limit bucket (M13)", () => {
    expect(isMatchDemoDownloadPath("/matches/42/demo")).toBe(true);
    expect(isMatchDemoDownloadPath("/matches/42/demo/")).toBe(true);
    expect(isMatchDemoDownloadPath("/matches/42")).toBe(false);
    expect(isMatchDemoDownloadPath("/matches/abc/demo")).toBe(false);

    expect(selectRateLimiterBucket("/matches/42/demo", "GET")).toBe("demoDownload");
    expect(selectRateLimiterBucket("/matches/42/flag", "POST")).toBe("matchFlag");
    expect(selectRateLimiterBucket("/matches/42", "GET")).toBe("page");
  });
});
