import { describe, expect, it } from "vitest";
import {
  isNeutralDemoR2Key,
  resolvePublicDemoMetadata,
  synthesizeSanitizedDemoFilename,
} from "../src/lib/demoPrivacy.js";
import { getWebEnv } from "../src/lib/env.js";

describe("Public demo filename & URL privacy", () => {
  const env = getWebEnv({
    PUBLIC_SITE_URL: "https://warforkranked.com",
    R2_PUBLIC_BASE_URL: "https://files.warforkranked.com",
  });

  it("synthesizes sanitized demo filenames without brackets or unsafe characters", () => {
    const filename = synthesizeSanitizedDemoFilename({
      startedAt: new Date("2026-12-20T18:05:00Z"),
      gametype: "duel",
      mapName: "wfdm12",
      participantNames: ["[Redacted]", "Clean Player"],
      matchId: 42,
    });
    expect(filename).toBe(
      "2026-12-20_18-05_duel_wfdm12_Redacted_vs_Clean_Player.wfdz22",
    );
  });

  it("detects neutral matchUuid R2 keys", () => {
    expect(
      isNeutralDemoR2Key(
        "demos/duel/2026/12/1787850600_duel_wfdm12_a4f9c2.wfdz22",
        "1787850600_duel_wfdm12_a4f9c2",
      ),
    ).toBe(true);
    expect(
      isNeutralDemoR2Key(
        "demos/duel/2026/12/2026-12-20_18-05_duel_wfdm12_Bad_vs_Good.wfdz22",
        "1787850600_duel_wfdm12_a4f9c2",
      ),
    ).toBe(false);
  });

  it("preserves direct R2 URL for unmoderated matches, proxies slur-redacted matches via /matches/[id]/demo, and suppresses downloads for obscured or hidden-profile participants", () => {
    const clean = resolvePublicDemoMetadata({
      matchId: 10,
      matchUuid: "m-10",
      startedAt: new Date("2026-12-20T18:05:00Z"),
      gametype: "duel",
      mapName: "wfdm12",
      rawDemoFilename: "2026-12-20_18-05_duel_wfdm12_Alice_vs_Bob.wfdz22",
      rawDemoR2Key: "demos/duel/2026/12/m-10.wfdz22",
      participants: [
        {
          nameClean: "Alice",
          isObscured: false,
          isSlurRedacted: false,
          profileHidden: false,
        },
        {
          nameClean: "Bob",
          isObscured: false,
          isSlurRedacted: false,
          profileHidden: false,
        },
      ],
      isTextSlur: () => false,
      env,
    });
    expect(clean.isSanitized).toBe(false);
    expect(clean.isDownloadSuppressed).toBe(false);
    expect(clean.demoFilename).toBe(
      "2026-12-20_18-05_duel_wfdm12_Alice_vs_Bob.wfdz22",
    );
    expect(clean.demoUrl).toBe(
      "https://files.warforkranked.com/demos/duel/2026/12/m-10.wfdz22",
    );

    const slurRedacted = resolvePublicDemoMetadata({
      matchId: 11,
      matchUuid: "m-11",
      startedAt: new Date("2026-12-20T18:05:00Z"),
      gametype: "duel",
      mapName: "wfdm12",
      rawDemoFilename: "2026-12-20_18-05_duel_wfdm12_RawSlurName_vs_Bob.wfdz22",
      rawDemoR2Key:
        "demos/duel/2026/12/2026-12-20_18-05_duel_wfdm12_RawSlurName_vs_Bob.wfdz22",
      participants: [
        {
          nameClean: "[Redacted]",
          isObscured: false,
          isSlurRedacted: true,
          profileHidden: false,
        },
        {
          nameClean: "Bob",
          isObscured: false,
          isSlurRedacted: false,
          profileHidden: false,
        },
      ],
      isTextSlur: () => false,
      env,
    });
    expect(slurRedacted.isSanitized).toBe(true);
    expect(slurRedacted.isDownloadSuppressed).toBe(false);
    expect(slurRedacted.demoFilename).toBe(
      "2026-12-20_18-05_duel_wfdm12_Redacted_vs_Bob.wfdz22",
    );
    expect(slurRedacted.demoUrl).toBe("/matches/11/demo");

    const obscured = resolvePublicDemoMetadata({
      matchId: 12,
      matchUuid: "m-12",
      startedAt: new Date("2026-12-20T18:05:00Z"),
      gametype: "duel",
      mapName: "wfdm12",
      rawDemoFilename: "2026-12-20_18-05_duel_wfdm12_SecretAlias_vs_Bob.wfdz22",
      rawDemoR2Key: "demos/duel/2026/12/m-12.wfdz22",
      participants: [
        {
          nameClean: "Player",
          isObscured: true,
          isSlurRedacted: false,
          profileHidden: false,
        },
        {
          nameClean: "Bob",
          isObscured: false,
          isSlurRedacted: false,
          profileHidden: false,
        },
      ],
      isTextSlur: () => false,
      env,
    });
    expect(obscured.isDownloadSuppressed).toBe(true);
    expect(obscured.hasDemoDownload).toBe(false);
    expect(obscured.demoFilename).toBeNull();
    expect(obscured.demoUrl).toBeNull();

    const hiddenProfile = resolvePublicDemoMetadata({
      matchId: 13,
      matchUuid: "m-13",
      startedAt: new Date("2026-12-20T18:05:00Z"),
      gametype: "duel",
      mapName: "wfdm12",
      rawDemoFilename: "2026-12-20_18-05_duel_wfdm12_BannedUser_vs_Bob.wfdz22",
      rawDemoR2Key: "demos/duel/2026/12/m-13.wfdz22",
      participants: [
        {
          nameClean: "[Hidden]",
          isObscured: false,
          isSlurRedacted: false,
          profileHidden: true,
        },
        {
          nameClean: "Bob",
          isObscured: false,
          isSlurRedacted: false,
          profileHidden: false,
        },
      ],
      isTextSlur: () => false,
      env,
    });
    expect(hiddenProfile.isDownloadSuppressed).toBe(true);
    expect(hiddenProfile.hasDemoDownload).toBe(false);
    expect(hiddenProfile.demoFilename).toBeNull();
    expect(hiddenProfile.demoUrl).toBeNull();
  });
});
