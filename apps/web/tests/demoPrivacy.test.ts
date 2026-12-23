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

  it("preserves direct R2 URL for unmoderated matches and routes moderated matches through /matches/[id]/demo", () => {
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
    expect(clean.demoFilename).toBe(
      "2026-12-20_18-05_duel_wfdm12_Alice_vs_Bob.wfdz22",
    );
    expect(clean.demoUrl).toBe(
      "https://files.warforkranked.com/demos/duel/2026/12/m-10.wfdz22",
    );

    const obscured = resolvePublicDemoMetadata({
      matchId: 11,
      matchUuid: "m-11",
      startedAt: new Date("2026-12-20T18:05:00Z"),
      gametype: "duel",
      mapName: "wfdm12",
      rawDemoFilename: "2026-12-20_18-05_duel_wfdm12_RawBadName_vs_Bob.wfdz22",
      rawDemoR2Key:
        "demos/duel/2026/12/2026-12-20_18-05_duel_wfdm12_RawBadName_vs_Bob.wfdz22",
      participants: [
        {
          nameClean: "[Redacted]",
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
    expect(obscured.isSanitized).toBe(true);
    expect(obscured.demoFilename).toBe(
      "2026-12-20_18-05_duel_wfdm12_Redacted_vs_Bob.wfdz22",
    );
    expect(obscured.demoUrl).toBe("/matches/11/demo");
  });
});
