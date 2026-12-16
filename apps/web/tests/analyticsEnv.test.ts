import { describe, expect, it } from "vitest";
import { getWebEnv } from "../src/lib/env.js";

describe("Analytics env configuration", () => {
  it("disables analytics when ANALYTICS_SITE_ID is unset, empty, or placeholder", () => {
    expect(getWebEnv({}).analyticsSiteId).toBeNull();
    expect(getWebEnv({ ANALYTICS_SITE_ID: "" }).analyticsSiteId).toBeNull();
    expect(getWebEnv({ ANALYTICS_SITE_ID: "   " }).analyticsSiteId).toBeNull();
    expect(
      getWebEnv({ ANALYTICS_SITE_ID: "your_site_id" }).analyticsSiteId,
    ).toBeNull();
    expect(getWebEnv({}).analyticsScriptPath).toBe("/analytics/script.js");
  });

  it("accepts valid Bearlytics site IDs and rejects invalid ones", () => {
    expect(getWebEnv({ ANALYTICS_SITE_ID: "ABCDEFG" }).analyticsSiteId).toBe(
      "ABCDEFG",
    );
    expect(
      getWebEnv({ ANALYTICS_SITE_ID: "  wf_site-1  " }).analyticsSiteId,
    ).toBe("wf_site-1");

    expect(
      getWebEnv({ ANALYTICS_SITE_ID: "bad site" }).analyticsSiteId,
    ).toBeNull();
    expect(
      getWebEnv({ ANALYTICS_SITE_ID: "bad/site" }).analyticsSiteId,
    ).toBeNull();
    expect(
      getWebEnv({ ANALYTICS_SITE_ID: 'bad"site' }).analyticsSiteId,
    ).toBeNull();
    expect(
      getWebEnv({ ANALYTICS_SITE_ID: "A".repeat(21) }).analyticsSiteId,
    ).toBeNull();
  });

  it("sanitizes ANALYTICS_SCRIPT_PATH to safe same-origin paths", () => {
    expect(
      getWebEnv({ ANALYTICS_SCRIPT_PATH: "/stats/script.js" })
        .analyticsScriptPath,
    ).toBe("/stats/script.js");

    expect(
      getWebEnv({ ANALYTICS_SCRIPT_PATH: "//evil.example/script.js" })
        .analyticsScriptPath,
    ).toBe("/analytics/script.js");
    expect(
      getWebEnv({ ANALYTICS_SCRIPT_PATH: "https://evil.example/script.js" })
        .analyticsScriptPath,
    ).toBe("/analytics/script.js");
    expect(
      getWebEnv({ ANALYTICS_SCRIPT_PATH: "/analytics/../secret.js" })
        .analyticsScriptPath,
    ).toBe("/analytics/script.js");
  });
});
