import { describe, expect, it, vi } from "vitest";
import type { PutObjectCommand } from "@aws-sdk/client-s3";
import type { Logger } from "../src/logger.js";
import {
  buildDemoR2Key,
  buildNeutralDemoR2Key,
  createR2Uploader,
  isR2Configured,
  sanitizeContentDispositionFilename,
  type S3ClientLike,
} from "../src/storage/r2.js";

function createTestLogger() {
  const entries: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];

  const logger: Logger = {
    debug: (event, fields) => entries.push({ level: "debug", event, fields }),
    info: (event, fields) => entries.push({ level: "info", event, fields }),
    warn: (event, fields) => entries.push({ level: "warn", event, fields }),
    error: (event, fields) => entries.push({ level: "error", event, fields }),
  };

  return { logger, entries };
}

describe("isR2Configured", () => {
  it("returns false when required vars are missing or empty", () => {
    expect(isR2Configured({})).toBe(false);
    expect(
      isR2Configured({
        r2AccountId: "acct123",
        r2AccessKeyId: "",
        r2SecretAccessKey: "secret",
        r2BucketName: "warfork-ranked-files",
      }),
    ).toBe(false);
    expect(
      isR2Configured({
        r2AccountId: "   ",
        r2AccessKeyId: "key",
        r2SecretAccessKey: "secret",
        r2BucketName: "warfork-ranked-files",
      }),
    ).toBe(false);
  });

  it("returns false when any required var starts with your_ placeholder", () => {
    expect(
      isR2Configured({
        r2AccountId: "your_cloudflare_account_id",
        r2AccessKeyId: "real_key",
        r2SecretAccessKey: "real_secret",
        r2BucketName: "warfork-ranked-files",
      }),
    ).toBe(false);

    expect(
      isR2Configured({
        r2AccountId: "real_acct",
        r2AccessKeyId: "YOUR_R2_ACCESS_KEY",
        r2SecretAccessKey: "real_secret",
        r2BucketName: "warfork-ranked-files",
      }),
    ).toBe(false);

    expect(
      isR2Configured({
        r2AccountId: "real_acct",
        r2AccessKeyId: "real_key",
        r2SecretAccessKey: "your_r2_secret_key",
        r2BucketName: "warfork-ranked-files",
      }),
    ).toBe(false);

    expect(
      isR2Configured({
        r2AccountId: "real_acct",
        r2AccessKeyId: "real_key",
        r2SecretAccessKey: "real_secret",
        r2BucketName: "your_bucket",
      }),
    ).toBe(false);
  });

  it("returns true for valid configuration (camelCase or R2_* keys)", () => {
    expect(
      isR2Configured({
        r2AccountId: "abcdef123456",
        r2AccessKeyId: "ak_live_123",
        r2SecretAccessKey: "sk_live_456",
        r2BucketName: "warfork-ranked-files",
      }),
    ).toBe(true);

    expect(
      isR2Configured({
        R2_ACCOUNT_ID: "abcdef123456",
        R2_ACCESS_KEY_ID: "ak_live_123",
        R2_SECRET_ACCESS_KEY: "sk_live_456",
        R2_BUCKET_NAME: "warfork-ranked-files",
      }),
    ).toBe(true);
  });
});

describe("buildDemoR2Key", () => {
  it("formats demos/{gametype}/{YYYY}/{MM}/{demoFilename} using zero-padded UTC date", () => {
    expect(
      buildDemoR2Key(
        "duel",
        "2026-08-27T17:10:00Z",
        "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
      ),
    ).toBe(
      "demos/duel/2026/08/2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
    );

    // Offset timestamp crossing UTC month/year boundary (2026-12-31 23:30 UTC-2 => 2027-01-01 01:30 UTC)
    expect(
      buildDemoR2Key("DUEL", "2026-12-31T23:30:00-02:00", "match.wfdz22"),
    ).toBe("demos/duel/2027/01/match.wfdz22");

    // Date instance input with path prefix stripped
    expect(
      buildDemoR2Key(
        "duel",
        new Date(Date.UTC(2026, 0, 5, 9, 0, 0)),
        "../demos/server/sample.wfdz22",
      ),
    ).toBe("demos/duel/2026/01/sample.wfdz22");
  });

  it("sanitizes player-nickname punctuation such as parentheses and brackets in demo filenames", () => {
    expect(
      buildDemoR2Key(
        "duel",
        "2026-12-20T22:53:00Z",
        "2026-12-20_22-53_duel_ranked_wfdm5_vrrvs99handi_()vamp__auto5952.wfdz22",
      ),
    ).toBe(
      "demos/duel/2026/12/2026-12-20_22-53_duel_ranked_wfdm5_vrrvs99handi__vamp__auto5952.wfdz22",
    );

    expect(
      buildDemoR2Key(
        "duel",
        "2026-12-20T22:53:00Z",
        "2026-12-20_22-53_duel_ranked_wfdm5_[tag]_vs_(p2).wfdz22",
      ),
    ).toBe(
      "demos/duel/2026/12/2026-12-20_22-53_duel_ranked_wfdm5__tag__vs__p2_.wfdz22",
    );

    expect(
      buildDemoR2Key(
        "duel",
        "2026-12-20T22:53:00Z",
        "2026-12-20_22-53_duel_ranked_wfdm5_a_vs_b.wfdz22",
        "eu-duel-1",
      ),
    ).toBe(
      "demos/duel/2026/12/eu-duel-1/2026-12-20_22-53_duel_ranked_wfdm5_a_vs_b.wfdz22",
    );
  });

  it("throws on invalid date or empty/unsafe filename", () => {
    expect(() => buildDemoR2Key("duel", "not-a-date", "a.wfdz22")).toThrow(
      /Invalid startedAt/i,
    );
    expect(() =>
      buildDemoR2Key("duel", "2026-08-27T17:10:00Z", "   "),
    ).toThrow(/Invalid demoFilename/i);
    expect(() =>
      buildDemoR2Key("duel", "2026-08-27T17:10:00Z", ".hidden.wfdz22"),
    ).toThrow(/Invalid demoFilename/i);
    expect(() =>
      buildDemoR2Key("duel", "2026-08-27T17:10:00Z", ".."),
    ).toThrow(/Invalid demoFilename/i);
    expect(() =>
      buildDemoR2Key("duel", "2026-08-27T17:10:00Z", "a..b.wfdz22"),
    ).toThrow(/Invalid demoFilename/i);
    expect(() =>
      buildDemoR2Key("duel", "2026-08-27T17:10:00Z", "bad\nname.wfdz22"),
    ).toThrow(/Invalid demoFilename/i);
  });
});

describe("createR2Uploader", () => {
  it("returns a disabled no-op uploader when R2 is unconfigured", async () => {
    const { logger, entries } = createTestLogger();
    const uploader = createR2Uploader(
      {
        r2AccountId: "your_cloudflare_account_id",
        r2AccessKeyId: "your_r2_access_key",
        r2SecretAccessKey: "your_r2_secret_key",
        r2BucketName: "warfork-ranked-files",
      },
      { logger },
    );

    expect(uploader.enabled).toBe(false);

    const result = await uploader.uploadDemo({
      gametype: "duel",
      startedAt: "2026-08-27T17:10:00Z",
      demoFilename: "test.wfdz22",
      body: Buffer.from("demo-bytes"),
    });

    expect(result).toBeNull();
    expect(entries).toContainEqual({
      level: "info",
      event: "r2_disabled_skipping_upload",
      fields: {
        gametype: "duel",
        demoFilename: "test.wfdz22",
      },
    });
  });

  it("uploads with PutObjectCommand, octet-stream ContentType, and sanitized ContentDisposition when configured", async () => {
    const { logger } = createTestLogger();
    const sentCommands: PutObjectCommand[] = [];
    const mockS3: S3ClientLike = {
      send: vi.fn(async (cmd: PutObjectCommand) => {
        sentCommands.push(cmd);
        return {};
      }),
    };

    const uploader = createR2Uploader(
      {
        r2AccountId: "acct999",
        r2AccessKeyId: "ak_live_999",
        r2SecretAccessKey: "sk_live_999",
        r2BucketName: "warfork-ranked-files",
      },
      { logger, s3Client: mockS3 },
    );

    expect(uploader.enabled).toBe(true);

    const body = Buffer.from("wfdz22-binary-payload");
    const filename = '2026-08-27_17-10_duel_wfdm12_a_vs_b_auto1.wfdz22';
    const key = await uploader.uploadDemo({
      gametype: "duel",
      startedAt: "2026-08-27T17:10:00Z",
      demoFilename: filename,
      body,
    });

    expect(key).toBe(`demos/duel/2026/08/${filename}`);
    expect(sentCommands).toHaveLength(1);

    const input = sentCommands[0]?.input;
    expect(input?.Bucket).toBe("warfork-ranked-files");
    expect(input?.Key).toBe(`demos/duel/2026/08/${filename}`);
    expect(input?.Body).toBe(body);
    expect(input?.ContentType).toBe("application/octet-stream");
    expect(input?.ContentDisposition).toBe(
      `attachment; filename="${sanitizeContentDispositionFilename(filename)}"`,
    );
  });

  it("uploads .pk3 files under basewf/ for Warfork FastDL and lists R2 objects", async () => {
    const { logger } = createTestLogger();
    const sentCommands: unknown[] = [];
    const mockS3: S3ClientLike = {
      send: vi.fn(async (cmd: unknown) => {
        sentCommands.push(cmd);
        const ctorName = (cmd as { constructor?: { name?: string } })?.constructor
          ?.name;
        if (ctorName === "ListObjectsV2Command") {
          return {
            Contents: [
              { Key: "basewf/map_36dm22_023.pk3", Size: 550337 },
              { Key: "basewf/map_acidwdm2.pk3", Size: 2373596 },
            ],
            IsTruncated: false,
          };
        }
        return {};
      }),
    };

    const uploader = createR2Uploader(
      {
        r2AccountId: "acct999",
        r2AccessKeyId: "ak_live_999",
        r2SecretAccessKey: "sk_live_999",
        r2BucketName: "warfork-ranked-files",
      },
      { logger, s3Client: mockS3 },
    );

    const pk3Key = await uploader.uploadMapPk3({
      filename: "map_36dm22_023.pk3",
      body: Buffer.from("PK\x03\x04test"),
    });
    expect(pk3Key).toBe("basewf/map_36dm22_023.pk3");

    const listed = await uploader.listObjects("basewf/");
    expect(listed).toEqual([
      { key: "basewf/map_36dm22_023.pk3", size: 550337 },
      { key: "basewf/map_acidwdm2.pk3", size: 2373596 },
    ]);
  });

  it("lists entire bucket across pages when prefix is empty and deletes objects cleanly", async () => {
    const { logger, entries } = createTestLogger();
    const sentCommands: Array<{ name: string; input: Record<string, unknown> }> = [];
    let listCalls = 0;

    const mockS3: S3ClientLike = {
      send: vi.fn(async (cmd: unknown) => {
        const name =
          (cmd as { constructor?: { name?: string } })?.constructor?.name ?? "";
        const input =
          (cmd as { input?: Record<string, unknown> })?.input ?? {};
        sentCommands.push({ name, input });

        if (name === "ListObjectsV2Command") {
          listCalls += 1;
          if (listCalls === 1) {
            return {
              Contents: [{ Key: "demos/duel/2026/12/a.wfdz22", Size: 1000 }],
              IsTruncated: true,
              NextContinuationToken: "page-2",
            };
          }
          return {
            Contents: [{ Key: "clips/public/2026/12/clip_1_v1.mp4", Size: 5000 }],
            IsTruncated: false,
          };
        }
        return {};
      }),
    };

    const uploader = createR2Uploader(
      {
        r2AccountId: "acct999",
        r2AccessKeyId: "ak_live_999",
        r2SecretAccessKey: "sk_live_999",
        r2BucketName: "warfork-ranked-files",
      },
      { logger, s3Client: mockS3 },
    );

    const all = await uploader.listObjects("");
    expect(all).toEqual([
      { key: "demos/duel/2026/12/a.wfdz22", size: 1000 },
      { key: "clips/public/2026/12/clip_1_v1.mp4", size: 5000 },
    ]);
    expect(sentCommands[0]?.input.Prefix).toBeUndefined();
    expect(sentCommands[1]?.input.ContinuationToken).toBe("page-2");

    await uploader.deleteObject("/clips/exports/2026/12/export_1_1080p60.mp4");
    const deleteCmd = sentCommands.find((c) => c.name === "DeleteObjectCommand");
    expect(deleteCmd?.input).toEqual({
      Bucket: "warfork-ranked-files",
      Key: "clips/exports/2026/12/export_1_1080p60.mp4",
    });
    expect(entries).toContainEqual({
      level: "info",
      event: "r2_object_deleted",
      fields: {
        bucket: "warfork-ranked-files",
        key: "clips/exports/2026/12/export_1_1080p60.mp4",
      },
    });
  });

  it("no-ops deleteObject when R2 is disabled", async () => {
    const { logger, entries } = createTestLogger();
    const uploader = createR2Uploader({}, { logger });
    await uploader.deleteObject("clips/public/2026/12/clip_1_v1.mp4");
    expect(entries).toContainEqual({
      level: "info",
      event: "r2_disabled_skipping_delete",
      fields: { key: "clips/public/2026/12/clip_1_v1.mp4" },
    });
  });

  it("builds neutral matchUuid R2 keys and uses them in uploadDemo when matchUuid is provided", async () => {
    expect(
      buildNeutralDemoR2Key(
        "duel",
        "2026-12-20T22:53:00Z",
        "1787850600_duel_wfdm12_a4f9c2",
      ),
    ).toBe("demos/duel/2026/12/1787850600_duel_wfdm12_a4f9c2.wfdz22");

    const { logger } = createTestLogger();
    const sentCommands: PutObjectCommand[] = [];
    const mockS3: S3ClientLike = {
      send: vi.fn(async (cmd: PutObjectCommand) => {
        sentCommands.push(cmd);
        return {};
      }),
    };

    const uploader = createR2Uploader(
      {
        r2AccountId: "acct999",
        r2AccessKeyId: "ak_live_999",
        r2SecretAccessKey: "sk_live_999",
        r2BucketName: "warfork-ranked-files",
      },
      { logger, s3Client: mockS3 },
    );

    const key = await uploader.uploadDemo({
      gametype: "duel",
      startedAt: "2026-12-20T22:53:00Z",
      demoFilename: "2026-12-20_22-53_duel_wfdm12_BadName_vs_Other_auto1.wfdz22",
      matchUuid: "1787850600_duel_wfdm12_a4f9c2",
      body: Buffer.from("demo-bytes"),
    });

    expect(key).toBe("demos/duel/2026/12/1787850600_duel_wfdm12_a4f9c2.wfdz22");
    expect(sentCommands[0]?.input?.Key).toBe(
      "demos/duel/2026/12/1787850600_duel_wfdm12_a4f9c2.wfdz22",
    );
    expect(sentCommands[0]?.input?.ContentDisposition).toBe(
      'attachment; filename="1787850600_duel_wfdm12_a4f9c2.wfdz22"',
    );
  });
});
