import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { ClipExportTier } from "@warfork-ranked/shared";
import { defaultLogger, type Logger } from "./logger.js";

export interface R2EnvInput {
  r2AccountId?: string;
  r2AccessKeyId?: string;
  r2SecretAccessKey?: string;
  r2BucketName?: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET_NAME?: string;
}

export interface R2ObjectSummary {
  key: string;
  size: number;
}

export interface UploadFileOptions {
  contentType: string;
  cacheControl?: string;
  contentDisposition?: string;
}

export interface ClipR2Client {
  readonly enabled: boolean;
  downloadObject(key: string): Promise<Buffer>;
  downloadObjectToFile?(key: string, destPath: string): Promise<number>;
  uploadBuffer(
    key: string,
    body: Buffer | Uint8Array,
    options: UploadFileOptions,
  ): Promise<string>;
  uploadFile(
    key: string,
    filePath: string,
    options: UploadFileOptions,
  ): Promise<{ key: string; sizeBytes: number }>;
  deleteObject?(key: string): Promise<void>;
  listObjects(prefix: string): Promise<R2ObjectSummary[]>;
}

const R2_META_TIMEOUT_MS = 30_000;
const R2_DOWNLOAD_TIMEOUT_MS = 120_000;
const R2_UPLOAD_TIMEOUT_MS = 300_000;

export interface S3ClientLike {
  send(
    command:
      | PutObjectCommand
      | GetObjectCommand
      | ListObjectsV2Command
      | DeleteObjectCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown>;
}

function isMissingOrPlaceholder(value: string | undefined): boolean {
  if (!value) {
    return true;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.toLowerCase().startsWith("your_");
}

export function isR2Configured(env: R2EnvInput): boolean {
  const accountId = env.r2AccountId ?? env.R2_ACCOUNT_ID;
  const accessKeyId = env.r2AccessKeyId ?? env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.r2SecretAccessKey ?? env.R2_SECRET_ACCESS_KEY;
  const bucketName = env.r2BucketName ?? env.R2_BUCKET_NAME;
  return (
    !isMissingOrPlaceholder(accountId) &&
    !isMissingOrPlaceholder(accessKeyId) &&
    !isMissingOrPlaceholder(secretAccessKey) &&
    !isMissingOrPlaceholder(bucketName)
  );
}

function formatUtcYearMonth(date: Date): { year: string; month: string } {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return { year, month };
}

/**
 * `clips/public/{YYYY}/{MM}/clip_{id}_v{take}.mp4`
 */
export function buildPublicClipR2Key(
  clipId: number,
  takeNumber: number,
  date: Date = new Date(),
): string {
  const { year, month } = formatUtcYearMonth(date);
  return `clips/public/${year}/${month}/clip_${clipId}_v${takeNumber}.mp4`;
}

/**
 * `clips/thumbs/{YYYY}/{MM}/clip_{id}_v{take}.webp`
 */
export function buildClipThumbnailR2Key(
  clipId: number,
  takeNumber: number,
  date: Date = new Date(),
): string {
  const { year, month } = formatUtcYearMonth(date);
  return `clips/thumbs/${year}/${month}/clip_${clipId}_v${takeNumber}.webp`;
}

/**
 * `clips/exports/{YYYY}/{MM}/export_{exportId}_{tier}.mp4`
 */
export function buildClipExportR2Key(
  exportId: number,
  tier: ClipExportTier,
  date: Date = new Date(),
): string {
  const { year, month } = formatUtcYearMonth(date);
  return `clips/exports/${year}/${month}/export_${exportId}_${tier}.mp4`;
}

/**
 * `competitions/vods/{YYYY}/{MM}/comp_{competitionId}_match_{cupMatchId}_vod_{vodId}.mp4`
 */
export function buildCupVodR2Key(
  competitionId: number,
  cupMatchId: number,
  vodId: number,
  date: Date = new Date(),
): string {
  const { year, month } = formatUtcYearMonth(date);
  return `competitions/vods/${year}/${month}/comp_${competitionId}_match_${cupMatchId}_vod_${vodId}.mp4`;
}

export function createClipR2Client(
  env: R2EnvInput,
  options: { logger?: Logger; s3Client?: S3ClientLike } = {},
): ClipR2Client {
  const logger = options.logger ?? defaultLogger;

  if (!isR2Configured(env)) {
    return {
      enabled: false,
      async downloadObject(key: string): Promise<Buffer> {
        throw new Error(`R2 is not configured; cannot download "${key}".`);
      },
      async downloadObjectToFile(key: string): Promise<number> {
        throw new Error(`R2 is not configured; cannot download "${key}".`);
      },
      async uploadBuffer(key: string): Promise<string> {
        throw new Error(`R2 is not configured; cannot upload "${key}".`);
      },
      async uploadFile(key: string): Promise<{ key: string; sizeBytes: number }> {
        throw new Error(`R2 is not configured; cannot upload "${key}".`);
      },
      async deleteObject(): Promise<void> {
        return;
      },
      async listObjects(): Promise<R2ObjectSummary[]> {
        return [];
      },
    };
  }

  const accountId = (env.r2AccountId ?? env.R2_ACCOUNT_ID)!.trim();
  const accessKeyId = (env.r2AccessKeyId ?? env.R2_ACCESS_KEY_ID)!.trim();
  const secretAccessKey = (
    env.r2SecretAccessKey ?? env.R2_SECRET_ACCESS_KEY
  )!.trim();
  const bucketName = (env.r2BucketName ?? env.R2_BUCKET_NAME)!.trim();

  const s3Client: S3ClientLike =
    options.s3Client ??
    new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
    });

  const uploadBuffer = async (
    key: string,
    body: Buffer | Uint8Array,
    uploadOptions: UploadFileOptions,
  ): Promise<string> => {
    const normalizedKey = key.replace(/^\/+/, "");
    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: normalizedKey,
        Body: body,
        ContentType: uploadOptions.contentType,
        ...(uploadOptions.cacheControl
          ? { CacheControl: uploadOptions.cacheControl }
          : {}),
        ...(uploadOptions.contentDisposition
          ? { ContentDisposition: uploadOptions.contentDisposition }
          : {}),
      }),
      { abortSignal: AbortSignal.timeout(R2_UPLOAD_TIMEOUT_MS) },
    );
    logger.info("r2_clip_object_uploaded", {
      bucket: bucketName,
      key: normalizedKey,
      sizeBytes: body.byteLength,
      contentType: uploadOptions.contentType,
    });
    return normalizedKey;
  };

  return {
    enabled: true,
    async downloadObject(key: string): Promise<Buffer> {
      const normalizedKey = key.replace(/^\/+/, "");
      const res = (await s3Client.send(
        new GetObjectCommand({
          Bucket: bucketName,
          Key: normalizedKey,
        }),
        { abortSignal: AbortSignal.timeout(R2_DOWNLOAD_TIMEOUT_MS) },
      )) as {
        Body?: {
          transformToByteArray?: () => Promise<Uint8Array>;
          [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
        };
      };

      if (!res.Body) {
        throw new Error(`R2 object "${normalizedKey}" returned an empty body.`);
      }
      if (typeof res.Body.transformToByteArray === "function") {
        return Buffer.from(await res.Body.transformToByteArray());
      }
      const chunks: Buffer[] = [];
      for await (const chunk of res.Body as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    },
    async downloadObjectToFile(key: string, destPath: string): Promise<number> {
      const normalizedKey = key.replace(/^\/+/, "");
      const res = (await s3Client.send(
        new GetObjectCommand({
          Bucket: bucketName,
          Key: normalizedKey,
        }),
        { abortSignal: AbortSignal.timeout(R2_DOWNLOAD_TIMEOUT_MS) },
      )) as {
        Body?:
          | Readable
          | {
              transformToByteArray?: () => Promise<Uint8Array>;
              [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
            };
      };

      if (!res.Body) {
        throw new Error(`R2 object "${normalizedKey}" returned an empty body.`);
      }

      if (res.Body instanceof Readable) {
        await pipeline(res.Body, createWriteStream(destPath));
      } else if (Symbol.asyncIterator in res.Body) {
        await pipeline(
          Readable.from(res.Body as AsyncIterable<Uint8Array>),
          createWriteStream(destPath),
        );
      } else if (typeof res.Body.transformToByteArray === "function") {
        const bytes = await res.Body.transformToByteArray();
        await pipeline(Readable.from([bytes]), createWriteStream(destPath));
      } else {
        throw new Error(`R2 object "${normalizedKey}" returned an unsupported body stream.`);
      }
      const st = await stat(destPath);
      return st.size;
    },
    uploadBuffer,
    async uploadFile(
      key: string,
      filePath: string,
      uploadOptions: UploadFileOptions,
    ): Promise<{ key: string; sizeBytes: number }> {
      const normalizedKey = key.replace(/^\/+/, "");
      const st = await stat(filePath);
      const stream = createReadStream(filePath);
      try {
        await s3Client.send(
          new PutObjectCommand({
            Bucket: bucketName,
            Key: normalizedKey,
            Body: stream,
            ContentLength: st.size,
            ContentType: uploadOptions.contentType,
            ...(uploadOptions.cacheControl
              ? { CacheControl: uploadOptions.cacheControl }
              : {}),
            ...(uploadOptions.contentDisposition
              ? { ContentDisposition: uploadOptions.contentDisposition }
              : {}),
          }),
          { abortSignal: AbortSignal.timeout(R2_UPLOAD_TIMEOUT_MS) },
        );
      } finally {
        stream.destroy();
      }
      logger.info("r2_clip_object_uploaded", {
        bucket: bucketName,
        key: normalizedKey,
        sizeBytes: st.size,
        contentType: uploadOptions.contentType,
      });
      return { key: normalizedKey, sizeBytes: st.size };
    },
    async deleteObject(key: string): Promise<void> {
      const normalizedKey = key.replace(/^\/+/, "");
      await s3Client.send(
        new DeleteObjectCommand({
          Bucket: bucketName,
          Key: normalizedKey,
        }),
        { abortSignal: AbortSignal.timeout(R2_META_TIMEOUT_MS) },
      );
    },
    async listObjects(prefix: string): Promise<R2ObjectSummary[]> {
      const normalizedPrefix = prefix.replace(/^\/+/, "");
      const results: R2ObjectSummary[] = [];
      let continuationToken: string | undefined;

      do {
        const res = (await s3Client.send(
          new ListObjectsV2Command({
            Bucket: bucketName,
            ...(normalizedPrefix.length > 0 ? { Prefix: normalizedPrefix } : {}),
            ContinuationToken: continuationToken,
          }),
          { abortSignal: AbortSignal.timeout(R2_META_TIMEOUT_MS) },
        )) as {
          Contents?: Array<{ Key?: string; Size?: number }>;
          IsTruncated?: boolean;
          NextContinuationToken?: string;
        };

        for (const item of res.Contents ?? []) {
          if (typeof item.Key === "string" && item.Key.length > 0) {
            results.push({
              key: item.Key,
              size: typeof item.Size === "number" ? item.Size : 0,
            });
          }
        }
        continuationToken = res.IsTruncated
          ? res.NextContinuationToken
          : undefined;
      } while (continuationToken);

      return results;
    },
  };
}
