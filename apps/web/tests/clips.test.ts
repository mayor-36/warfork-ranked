import { describe, expect, it } from "vitest";
import { redirectWithStatus } from "../src/lib/admin/pageHelpers.js";
import { validateHudPk3Upload } from "../src/lib/admin/uploads.js";
import { formatBytes } from "../src/lib/format.js";
import { extractClientIp } from "../src/lib/rateLimit.js";
import {
  canDeleteClip,
  canEditClipTiming,
  canHideClip,
  canViewClipEditor,
  DEFAULT_DAILY_EXPORT_LIMIT,
  evaluateExportQuota,
  exportJobPriority,
  getAllowedExportTiers,
  isClipOwner,
  MAX_ACTIVE_EXPORTS_PER_USER,
} from "../src/lib/clips/permissions.js";
import {
  generateLoginStateNonce,
  getPlayerSessionCookieName,
  isPlayerSessionExpired,
  PLAYER_SESSION_ABSOLUTE_TTL_MS,
  PLAYER_SESSION_IDLE_TIMEOUT_MS,
  sanitizeNextPath,
  verifyLoginStateNonce,
} from "../src/lib/playerSession.js";
import {
  isPlayerClipActionPath,
  isSameOriginMutation,
} from "../src/lib/requestGuards.js";

const CREATOR_ID = "76561198000000001";
const POV_ID = "76561198000000002";
const OTHER_ID = "76561198000000003";
const ADMIN_ID = "76561198000000099";

const sampleClip = {
  creatorSteamId: CREATOR_ID,
  povSteamId: POV_ID,
};

describe("player session isolation & helpers", () => {
  it("uses __Host- cookie prefix on HTTPS and plain name on HTTP", () => {
    expect(getPlayerSessionCookieName("https://warforkranked.com")).toBe(
      "__Host-wf_player_session",
    );
    expect(getPlayerSessionCookieName("http://localhost:4321")).toBe(
      "wf_player_session",
    );
  });

  it("sanitizes post-login next paths and rejects open redirects", () => {
    expect(sanitizeNextPath("/clips")).toBe("/clips");
    expect(sanitizeNextPath("/clips/42?foo=bar")).toBe("/clips/42?foo=bar");
    expect(sanitizeNextPath("//evil.com/clips")).toBeNull();
    expect(sanitizeNextPath("https://evil.com")).toBeNull();
    expect(sanitizeNextPath("/\\evil.com")).toBeNull();
    expect(sanitizeNextPath("clips/42")).toBeNull();
    expect(sanitizeNextPath("")).toBeNull();
    expect(sanitizeNextPath(null)).toBeNull();
    expect(sanitizeNextPath("/clips/\u0000bad")).toBeNull();
  });

  it("enforces idle and absolute session expiration", () => {
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    const active = {
      lastSeenAt: new Date(now - 60_000),
      expiresAt: new Date(now + 60_000),
    };
    expect(isPlayerSessionExpired(active, now)).toBe(false);

    const idleExpired = {
      lastSeenAt: new Date(now - PLAYER_SESSION_IDLE_TIMEOUT_MS),
      expiresAt: new Date(now + PLAYER_SESSION_ABSOLUTE_TTL_MS),
    };
    expect(isPlayerSessionExpired(idleExpired, now)).toBe(true);

    const absoluteExpired = {
      lastSeenAt: new Date(now - 1000),
      expiresAt: new Date(now),
    };
    expect(isPlayerSessionExpired(absoluteExpired, now)).toBe(true);
  });
});

describe("same-origin & player clip action guards", () => {
  it("matches Origin or Referer fallback against PUBLIC_SITE_URL", () => {
    const site = "https://warforkranked.com";
    expect(
      isSameOriginMutation(
        new Request(`${site}/clips/1/actions`, {
          method: "POST",
          headers: { origin: site },
        }),
        site,
      ),
    ).toBe(true);
    expect(
      isSameOriginMutation(
        new Request(`${site}/clips/1/actions`, {
          method: "POST",
          headers: { referer: `${site}/clips/1` },
        }),
        site,
      ),
    ).toBe(true);
    expect(
      isSameOriginMutation(
        new Request(`${site}/clips/1/actions`, {
          method: "POST",
          headers: { origin: "https://attacker.example" },
        }),
        site,
      ),
    ).toBe(false);
    expect(
      isSameOriginMutation(
        new Request(`${site}/clips/1/actions`, { method: "POST" }),
        site,
      ),
    ).toBe(false);
  });

  it("identifies player clip action routes strictly", () => {
    expect(isPlayerClipActionPath("/clips/123/actions")).toBe(true);
    expect(isPlayerClipActionPath("/clips/123/export")).toBe(true);
    expect(isPlayerClipActionPath("/clips/123/export/")).toBe(true);
    expect(isPlayerClipActionPath("/clips/abc/actions")).toBe(false);
    expect(isPlayerClipActionPath("/admin/clips")).toBe(false);
    expect(isPlayerClipActionPath("/api/v1/clips")).toBe(false);
  });
});

describe("clip permission matrix", () => {
  it("allows creator, POV player, and admin to edit timing and hide clips", () => {
    expect(isClipOwner({ steamId: CREATOR_ID, isAdmin: false }, sampleClip)).toBe(true);
    expect(isClipOwner({ steamId: POV_ID, isAdmin: false }, sampleClip)).toBe(true);
    expect(isClipOwner({ steamId: OTHER_ID, isAdmin: false }, sampleClip)).toBe(false);

    expect(canEditClipTiming(null, sampleClip)).toBe(false);
    expect(canEditClipTiming({ steamId: CREATOR_ID, isAdmin: false }, sampleClip)).toBe(true);
    expect(canEditClipTiming({ steamId: POV_ID, isAdmin: false }, sampleClip)).toBe(true);
    expect(canEditClipTiming({ steamId: OTHER_ID, isAdmin: false }, sampleClip)).toBe(false);
    expect(canEditClipTiming({ steamId: ADMIN_ID, isAdmin: true }, sampleClip)).toBe(true);
    expect(canHideClip({ steamId: OTHER_ID, isAdmin: false }, sampleClip)).toBe(false);
    expect(canDeleteClip({ steamId: CREATOR_ID, isAdmin: false }, sampleClip)).toBe(true);
    expect(canDeleteClip({ steamId: POV_ID, isAdmin: false }, sampleClip)).toBe(true);
    expect(canDeleteClip({ steamId: ADMIN_ID, isAdmin: true }, sampleClip)).toBe(true);
    expect(canDeleteClip({ steamId: OTHER_ID, isAdmin: false }, sampleClip)).toBe(false);
  });

  it("scopes export tiers by ownership unless canExportAnyClip or admin", () => {
    const ownerPerm = {
      allowedExportTiers: ["1080p60", "1440p60"],
      canExportAnyClip: false,
      dailyExportLimit: null,
    };
    const anyPerm = {
      allowedExportTiers: ["1080p60", "2160p60"],
      canExportAnyClip: true,
      dailyExportLimit: 5,
    };

    expect(getAllowedExportTiers(null, sampleClip, anyPerm)).toEqual([]);
    expect(
      getAllowedExportTiers({ steamId: CREATOR_ID, isAdmin: false }, sampleClip, ownerPerm),
    ).toEqual(["1080p60", "1440p60"]);
    expect(
      getAllowedExportTiers({ steamId: OTHER_ID, isAdmin: false }, sampleClip, ownerPerm),
    ).toEqual([]);
    expect(
      getAllowedExportTiers({ steamId: OTHER_ID, isAdmin: false }, sampleClip, anyPerm),
    ).toEqual(["1080p60", "2160p60"]);
    expect(
      getAllowedExportTiers({ steamId: ADMIN_ID, isAdmin: true }, sampleClip, null),
    ).toEqual(["1080p60", "1440p60", "2160p60"]);

    expect(
      canViewClipEditor({ steamId: OTHER_ID, isAdmin: false }, sampleClip, ownerPerm),
    ).toBe(false);
    expect(
      canViewClipEditor({ steamId: OTHER_ID, isAdmin: false }, sampleClip, anyPerm),
    ).toBe(true);
  });

  it("enforces concurrent and daily export quotas", () => {
    expect(
      evaluateExportQuota({
        isAdmin: false,
        activeCount: MAX_ACTIVE_EXPORTS_PER_USER,
        dailyCount: 0,
        dailyLimit: null,
      }).ok,
    ).toBe(false);

    expect(
      evaluateExportQuota({
        isAdmin: false,
        activeCount: 0,
        dailyCount: DEFAULT_DAILY_EXPORT_LIMIT,
        dailyLimit: null,
      }).ok,
    ).toBe(false);

    expect(
      evaluateExportQuota({
        isAdmin: false,
        activeCount: 0,
        dailyCount: 3,
        dailyLimit: 3,
      }).ok,
    ).toBe(false);

    expect(
      evaluateExportQuota({
        isAdmin: true,
        activeCount: 0,
        dailyCount: 500,
        dailyLimit: 1,
      }).ok,
    ).toBe(true);
  });

  it("assigns strictly descending export priorities", () => {
    expect(exportJobPriority("1080p60")).toBeGreaterThan(
      exportJobPriority("1440p60"),
    );
    expect(exportJobPriority("1440p60")).toBeGreaterThan(
      exportJobPriority("2160p60"),
    );
  });
});

function buildMinimalZip(entryNames: string[]): Buffer {
  const localHeaders: Buffer[] = [];
  const centralHeaders: Buffer[] = [];
  let offset = 0;
  for (const name of entryNames) {
    const nameBuf = Buffer.from(name, "utf8");
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);
    localHeaders.push(lfh);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centralHeaders.push(cd);

    offset += lfh.length;
  }
  const cdBuf = Buffer.concat(centralHeaders);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localHeaders, cdBuf, eocd]);
}

describe("Phase 5 web hardening helpers", () => {
  it("redirectWithStatus preserves existing query params using & instead of double ?", () => {
    const res = redirectWithStatus("/admin/clips?tab=assets", {
      notice: "Saved preset",
    });
    expect(res.headers.get("Location")).toBe(
      "/admin/clips?tab=assets&notice=Saved+preset",
    );
    const plain = redirectWithStatus("/clips", { notice: "Clip hidden." });
    expect(plain.headers.get("Location")).toBe("/clips?notice=Clip+hidden.");
  });

  it("validateHudPk3Upload rejects .cfg smuggling and ../ traversal while allowing .hud assets", () => {
    const goodZip = buildMinimalZip(["huds/clean.hud", "gfx/crosshair.png"]);
    expect(validateHudPk3Upload("clean_hud.pk3", goodZip).safeFilename).toBe(
      "clean_hud.pk3",
    );

    const cfgZip = buildMinimalZip(["autoexec.cfg"]);
    expect(() => validateHudPk3Upload("evil_hud.pk3", cfgZip)).toThrow(
      /forbidden file/i,
    );

    const travZip = buildMinimalZip(["../escape.hud"]);
    expect(() => validateHudPk3Upload("trav_hud.pk3", travZip)).toThrow(
      /Unsafe path entry/i,
    );
  });

  it("extractClientIp ignores spoofed leftmost X-Forwarded-For when clientAddress is known", () => {
    const req = new Request("https://warforkranked.com/clips/1/export", {
      headers: { "x-forwarded-for": "127.0.0.1, 203.0.113.55" },
    });
    expect(extractClientIp(req, "198.51.100.10", false)).toBe("198.51.100.10");
    expect(extractClientIp(req, undefined, false)).toBe("203.0.113.55");
  });

  it("formatBytes formats GB cleanly for the 10 GB R2 budget meter", () => {
    expect(formatBytes(9 * 1024 * 1024 * 1024)).toBe("9.00 GB");
    expect(formatBytes(10 * 1024 * 1024 * 1024)).toBe("10.00 GB");
  });

  it("verifies login state nonces in constant time", () => {
    const nonce = generateLoginStateNonce();
    expect(verifyLoginStateNonce(nonce, nonce)).toBe(true);
    expect(verifyLoginStateNonce(nonce, "wrong")).toBe(false);
    expect(verifyLoginStateNonce(undefined, nonce)).toBe(false);
  });
});
