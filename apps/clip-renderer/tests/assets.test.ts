import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  computeSha256Hex,
  syncAssetDescriptors,
  type PersistentAssetDescriptor,
} from "../src/assets.js";

describe("syncAssetDescriptors", () => {
  it("downloads missing custom map/HUD assets once, verifies SHA-256, and skips already-synced files", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-assets-test-"));
    const clientBasewf = join(tmp, "client-basewf");
    const assetsBasewf = join(tmp, "assets-basewf");
    mkdirSync(clientBasewf, { recursive: true });
    mkdirSync(assetsBasewf, { recursive: true });

    try {
      const mapBytes = Buffer.from("PK\x03\x04custom-map-bytes");
      const hudBytes = Buffer.from("// custom hud");
      const existingBytes = Buffer.from("PK\x03\x04already-baked");
      writeFileSync(join(clientBasewf, "map_baked.pk3"), existingBytes);

      const assets: PersistentAssetDescriptor[] = [
        {
          kind: "map_pk3",
          filename: "map_baked.pk3",
          r2Key: "basewf/map_baked.pk3",
          expectedSha256: computeSha256Hex(existingBytes),
        },
        {
          kind: "map_pk3",
          filename: "map_36dm22.pk3",
          r2Key: "basewf/map_36dm22.pk3",
          expectedSha256: computeSha256Hex(mapBytes),
        },
        {
          kind: "hud_file",
          filename: "clean_broadcast.hud",
          r2Key: "assets/huds/clean_broadcast.hud",
          expectedSha256: computeSha256Hex(hudBytes),
        },
      ];

      const downloadObject = vi.fn(async (key: string) => {
        if (key === "basewf/map_36dm22.pk3") return mapBytes;
        if (key === "assets/huds/clean_broadcast.hud") return hudBytes;
        throw new Error(`Unexpected download: ${key}`);
      });

      const first = await syncAssetDescriptors(
        assets,
        { enabled: true, downloadObject },
        { clientBasewfDir: clientBasewf, assetsBasewfDir: assetsBasewf },
      );

      expect(first.skipped).toEqual(["map_baked.pk3"]);
      expect(first.synced).toHaveLength(2);
      expect(downloadObject).toHaveBeenCalledTimes(2);
      expect(existsSync(join(assetsBasewf, "map_36dm22.pk3"))).toBe(true);
      expect(existsSync(join(assetsBasewf, "huds", "clean_broadcast.hud"))).toBe(
        true,
      );

      // Second run skips ALL assets with zero R2 downloads
      const second = await syncAssetDescriptors(
        assets,
        { enabled: true, downloadObject },
        { clientBasewfDir: clientBasewf, assetsBasewfDir: assetsBasewf },
      );
      expect(second.synced).toEqual([]);
      expect(second.skipped).toHaveLength(3);
      expect(downloadObject).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("throws on SHA-256 mismatch without leaving partial file behind", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-assets-bad-"));
    try {
      await expect(
        syncAssetDescriptors(
          [
            {
              kind: "map_pk3",
              filename: "map_corrupt.pk3",
              r2Key: "basewf/map_corrupt.pk3",
              expectedSha256: "0".repeat(64),
            },
          ],
          {
            enabled: true,
            downloadObject: async () => Buffer.from("bad-bytes"),
          },
          {
            clientBasewfDir: join(tmp, "client"),
            assetsBasewfDir: join(tmp, "assets"),
          },
        ),
      ).rejects.toThrow(/SHA-256 mismatch/i);
      expect(existsSync(join(tmp, "assets", "map_corrupt.pk3"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects path traversal in asset filenames before touching disk", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-assets-trav-"));
    try {
      await expect(
        syncAssetDescriptors(
          [
            {
              kind: "hud_pk3",
              filename: "../../evil.pk3",
              r2Key: "assets/huds/evil.pk3",
              expectedSha256: null,
            },
          ],
          {
            enabled: true,
            downloadObject: async () => Buffer.from("PK\x03\x04"),
          },
          {
            clientBasewfDir: join(tmp, "client"),
            assetsBasewfDir: join(tmp, "assets"),
          },
        ),
      ).rejects.toThrow(/Unsafe persistent asset filename/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
