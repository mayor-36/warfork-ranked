import { describe, expect, it } from "vitest";
import { getWebEnv } from "../src/lib/env.js";
import { resolveServerMapImageUrl } from "../src/lib/queries/servers.js";

describe("resolveServerMapImageUrl", () => {
  const envWithR2 = getWebEnv({
    PUBLIC_SITE_URL: "https://warforkranked.com",
    R2_PUBLIC_BASE_URL: "https://files.warforkranked.com",
  });

  it("prefers R2 thumbnail URL when thumbnailR2Key is set", () => {
    expect(
      resolveServerMapImageUrl("wfdm12", "maps/thumbnails/wfdm12.webp", envWithR2),
    ).toBe("https://files.warforkranked.com/maps/thumbnails/wfdm12.webp");
  });

  it("normalizes uppercase and padded map names and falls back to local map assets", () => {
    expect(resolveServerMapImageUrl("  WFDM12 ", null, envWithR2)).toBe(
      "/maps/wfdm12.webp",
    );
  });

  it("returns null safely for empty, missing, unsafe, or unknown map names", () => {
    expect(resolveServerMapImageUrl(null, null, envWithR2)).toBeNull();
    expect(resolveServerMapImageUrl(undefined, null, envWithR2)).toBeNull();
    expect(resolveServerMapImageUrl("   ", null, envWithR2)).toBeNull();
    expect(
      resolveServerMapImageUrl("../etc/passwd", null, envWithR2),
    ).toBeNull();
    expect(
      resolveServerMapImageUrl("nonexistent_map_xyz", null, envWithR2),
    ).toBeNull();
  });
});
