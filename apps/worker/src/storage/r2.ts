import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { defaultLogger, type Logger } from "../logger.js";

export interface R2EnvInput {
  r2AccountId?: string;
  r2AccessKeyId?: string;
  r2SecretAccessKey?: string;
  r2BucketName?: string;
  r2PublicBaseUrl?: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET_NAME?: string;
  R2_PUBLIC_BASE_URL?: string;
}

export interface UploadDemoParams {
  gametype: string;
  startedAt: Date | string;
  demoFilename: string;
  serverSlug?: string;
  matchUuid?: string;
  body: Buffer | Uint8Array;
}

export interface UploadMapThumbnailParams {
  slug: string;
  ext: "webp" | "jpg" | "png";
  contentType: string;
  body: Buffer | Uint8Array;
}

export interface UploadMapPk3Params {
  filename: string;
  body: Buffer | Uint8Array;
}

export interface R2ObjectSummary {
  key: string;
  size: number;
  lastModified?: Date;
}

export interface R2Uploader {
  readonly enabled: boolean;
  uploadDemo(params: UploadDemoParams): Promise<string | null>;
  uploadMapThumbnail?(params: UploadMapThumbnailParams): Promise<string | null>;
  uploadMapPk3?(params: UploadMapPk3Params): Promise<string | null>;
  uploadAsset?(
    key: string,
    body: Buffer | Uint8Array,
    contentType: string,
  ): Promise<string>;
  downloadObject?(key: string, maxBytes?: number): Promise<Buffer>;
  listObjects?(prefix: string): Promise<R2ObjectSummary[]>;
  deleteObject?(key: string): Promise<void>;
}

export interface R2FullUploader extends R2Uploader {
  uploadMapThumbnail(params: UploadMapThumbnailParams): Promise<string | null>;
  uploadMapPk3(params: UploadMapPk3Params): Promise<string | null>;
  uploadAsset(
    key: string,
    body: Buffer | Uint8Array,
    contentType: string,
  ): Promise<string>;
  downloadObject(key: string, maxBytes?: number): Promise<Buffer>;
  listObjects(prefix: string): Promise<R2ObjectSummary[]>;
  deleteObject(key: string): Promise<void>;
}

export const DEFAULT_R2_MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const R2_META_TIMEOUT_MS = 30_000;
const R2_DATA_TIMEOUT_MS = 120_000;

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

export interface CreateR2UploaderOptions {
  logger?: Logger;
  s3Client?: S3ClientLike;
}

interface ResolvedR2Values {
  accountId: string | undefined;
  accessKeyId: string | undefined;
  secretAccessKey: string | undefined;
  bucketName: string | undefined;
  publicBaseUrl: string | undefined;
}

function resolveR2Values(env: R2EnvInput): ResolvedR2Values {
  return {
    accountId: env.r2AccountId ?? env.R2_ACCOUNT_ID,
    accessKeyId: env.r2AccessKeyId ?? env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.r2SecretAccessKey ?? env.R2_SECRET_ACCESS_KEY,
    bucketName: env.r2BucketName ?? env.R2_BUCKET_NAME,
    publicBaseUrl: env.r2PublicBaseUrl ?? env.R2_PUBLIC_BASE_URL,
  };
}

function isMissingOrR2Placeholder(value: string | undefined): boolean {
  if (value === undefined) {
    return true;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return trimmed.toLowerCase().startsWith("your_");
}

/**
 * Returns true only when all required Cloudflare R2 settings
 * (accountId, accessKeyId, secretAccessKey, bucketName) are non-empty
 * and do not start with placeholder prefix `your_`.
 */
export function isR2Configured(env: R2EnvInput): boolean {
  const values = resolveR2Values(env);
  return (
    !isMissingOrR2Placeholder(values.accountId) &&
    !isMissingOrR2Placeholder(values.accessKeyId) &&
    !isMissingOrR2Placeholder(values.secretAccessKey) &&
    !isMissingOrR2Placeholder(values.bucketName)
  );
}

/**
 * Sanitizes a filename for safe inclusion inside an HTTP Content-Disposition header.
 */
export function sanitizeContentDispositionFilename(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const cleaned = base
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/["\\;\r\n]/g, "_")
    .trim();
  return cleaned.length > 0 ? cleaned : "demo.wfdz22";
}

function normalizeServerSlugSegment(
  serverSlug: string | undefined,
): string | null {
  if (serverSlug === undefined) {
    return null;
  }
  const normalized = serverSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "");
  if (normalized.length === 0) {
    throw new Error(`Invalid serverSlug for R2 demo key: "${serverSlug}"`);
  }
  return normalized;
}

/**
 * Builds the canonical Cloudflare R2 object key for a demo file:
 * `demos/{gametype}/{YYYY}/{MM}/{serverSlug}/{demoFilename}` when `serverSlug`
 * is provided, or `demos/{gametype}/{YYYY}/{MM}/{demoFilename}` otherwise.
 */
export function buildDemoR2Key(
  gametype: string,
  startedAt: Date | string,
  demoFilename: string,
  serverSlug?: string,
): string {
  const date = startedAt instanceof Date ? startedAt : new Date(startedAt);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid startedAt date for R2 demo key: "${String(startedAt)}"`);
  }

  const normalizedGametype = gametype
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "");
  if (normalizedGametype.length === 0) {
    throw new Error(`Invalid gametype for R2 demo key: "${gametype}"`);
  }

  const rawBase = (demoFilename.split(/[/\\]/).pop() ?? "").trim();
  if (
    rawBase.length === 0 ||
    rawBase === "." ||
    rawBase === ".." ||
    rawBase.startsWith(".") ||
    rawBase.includes("..") ||
    /[\0\r\n]/.test(rawBase)
  ) {
    throw new Error(`Invalid demoFilename for R2 demo key: "${demoFilename}"`);
  }

  const safeFilename = rawBase.replace(/[^A-Za-z0-9._-]+/g, "_");
  if (
    safeFilename.startsWith(".") ||
    !/[A-Za-z0-9]/.test(safeFilename) ||
    !/^[A-Za-z0-9._-]+$/.test(safeFilename)
  ) {
    throw new Error(`Invalid demoFilename for R2 demo key: "${demoFilename}"`);
  }

  const safeServerSlug = normalizeServerSlugSegment(serverSlug);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");

  return safeServerSlug
    ? `demos/${normalizedGametype}/${year}/${month}/${safeServerSlug}/${safeFilename}`
    : `demos/${normalizedGametype}/${year}/${month}/${safeFilename}`;
}

/**
 * Builds a privacy-safe neutral R2 object key for a demo file that never embeds
 * raw player names: `demos/{gametype}/{YYYY}/{MM}/{serverSlug}/{matchUuid}.wfdz22`
 * (or without `{serverSlug}` when omitted).
 */
export function buildNeutralDemoR2Key(
  gametype: string,
  startedAt: Date | string,
  matchUuid: string,
  serverSlug?: string,
): string {
  const trimmedUuid = matchUuid.trim();
  if (
    !trimmedUuid ||
    trimmedUuid.startsWith(".") ||
    trimmedUuid.includes("..") ||
    /[/\\\0\r\n]/.test(trimmedUuid)
  ) {
    throw new Error(`Invalid matchUuid for neutral R2 demo key: "${matchUuid}"`);
  }
  const safeStem = trimmedUuid.replace(/[^A-Za-z0-9._-]+/g, "_");
  if (!safeStem || safeStem.startsWith(".") || !/[A-Za-z0-9]/.test(safeStem)) {
    throw new Error(`Invalid matchUuid for neutral R2 demo key: "${matchUuid}"`);
  }
  const neutralFilename = safeStem.toLowerCase().endsWith(".wfdz22")
    ? safeStem
    : `${safeStem}.wfdz22`;
  return buildDemoR2Key(gametype, startedAt, neutralFilename, serverSlug);
}

/**
 * Creates a Cloudflare R2 demo uploader using the S3-compatible API.
 * When R2 is unconfigured (empty or `your_*` placeholders), returns a clean
 * no-op uploader that logs `r2_disabled_skipping_upload` and resolves to `null`.
 */
export function createR2Uploader(
  env: R2EnvInput,
  options: CreateR2UploaderOptions = {},
): R2FullUploader {
  const logger = options.logger ?? defaultLogger;

  if (!isR2Configured(env)) {
    return {
      enabled: false,
      async uploadDemo(params: UploadDemoParams): Promise<string | null> {
        logger.info("r2_disabled_skipping_upload", {
          gametype: params.gametype,
          demoFilename: params.demoFilename,
        });
        return null;
      },
      async uploadMapThumbnail(
        params: UploadMapThumbnailParams,
      ): Promise<string | null> {
        logger.info("r2_disabled_skipping_map_thumbnail", {
          slug: params.slug,
        });
        return null;
      },
      async uploadMapPk3(params: UploadMapPk3Params): Promise<string | null> {
        logger.info("r2_disabled_skipping_map_pk3", {
          filename: params.filename,
        });
        return null;
      },
      async uploadAsset(key: string): Promise<string> {
        throw new Error(
          `Cannot upload R2 object "${key}" while R2 storage is disabled/unconfigured.`,
        );
      },
      async downloadObject(key: string): Promise<Buffer> {
        throw new Error(
          `Cannot download R2 object "${key}" while R2 storage is disabled/unconfigured.`,
        );
      },
      async listObjects(): Promise<R2ObjectSummary[]> {
        return [];
      },
      async deleteObject(key: string): Promise<void> {
        logger.info("r2_disabled_skipping_delete", { key });
      },
    };
  }

  const values = resolveR2Values(env);
  const accountId = values.accountId!.trim();
  const accessKeyId = values.accessKeyId!.trim();
  const secretAccessKey = values.secretAccessKey!.trim();
  const bucketName = values.bucketName!.trim();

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

  return {
    enabled: true,
    async uploadDemo(params: UploadDemoParams): Promise<string | null> {
      const key = params.matchUuid
        ? buildNeutralDemoR2Key(
            params.gametype,
            params.startedAt,
            params.matchUuid,
            params.serverSlug,
          )
        : buildDemoR2Key(
            params.gametype,
            params.startedAt,
            params.demoFilename,
            params.serverSlug,
          );
      const dispositionBase = params.matchUuid
        ? (key.split("/").pop() ?? `${params.matchUuid}.wfdz22`)
        : params.demoFilename;
      const sanitizedFilename =
        sanitizeContentDispositionFilename(dispositionBase);

      const command = new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: params.body,
        ContentType: "application/octet-stream",
        ContentDisposition: `attachment; filename="${sanitizedFilename}"`,
      });

      await s3Client.send(command, {
        abortSignal: AbortSignal.timeout(R2_DATA_TIMEOUT_MS),
      });

      logger.info("r2_demo_uploaded", {
        bucket: bucketName,
        key,
        sizeBytes: params.body.byteLength,
      });

      return key;
    },
    async uploadMapThumbnail(
      params: UploadMapThumbnailParams,
    ): Promise<string | null> {
      const safeSlug = params.slug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "");
      if (!safeSlug) {
        throw new Error(`Invalid map slug for R2 thumbnail: "${params.slug}"`);
      }
      const key = `maps/thumbnails/${safeSlug}.${params.ext}`;
      await s3Client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: key,
          Body: params.body,
          ContentType: params.contentType,
          CacheControl: "public, max-age=86400",
        }),
        { abortSignal: AbortSignal.timeout(R2_DATA_TIMEOUT_MS) },
      );
      logger.info("r2_map_thumbnail_uploaded", {
        bucket: bucketName,
        key,
        sizeBytes: params.body.byteLength,
      });
      return key;
    },
    async uploadMapPk3(params: UploadMapPk3Params): Promise<string | null> {
      const safeFilename = (params.filename.split(/[/\\]/).pop() ?? "").trim();
      if (
        !safeFilename ||
        safeFilename.startsWith(".") ||
        !/^[A-Za-z0-9._-]+\.pk3$/i.test(safeFilename)
      ) {
        throw new Error(`Invalid .pk3 filename for R2 upload: "${params.filename}"`);
      }
      const key = `basewf/${safeFilename}`;
      const sanitized = sanitizeContentDispositionFilename(safeFilename);
      await s3Client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: key,
          Body: params.body,
          ContentType: "application/octet-stream",
          ContentDisposition: `attachment; filename="${sanitized}"`,
        }),
        { abortSignal: AbortSignal.timeout(R2_DATA_TIMEOUT_MS) },
      );
      logger.info("r2_map_pk3_uploaded", {
        bucket: bucketName,
        key,
        sizeBytes: params.body.byteLength,
      });
      return key;
    },
    async uploadAsset(
      key: string,
      body: Buffer | Uint8Array,
      contentType: string,
    ): Promise<string> {
      const normalizedKey = key.replace(/^\/+/, "");
      await s3Client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: normalizedKey,
          Body: body,
          ContentType: contentType,
        }),
        { abortSignal: AbortSignal.timeout(R2_DATA_TIMEOUT_MS) },
      );
      logger.info("r2_asset_uploaded", {
        bucket: bucketName,
        key: normalizedKey,
        sizeBytes: body.byteLength,
      });
      return normalizedKey;
    },
    async downloadObject(
      key: string,
      maxBytes: number = DEFAULT_R2_MAX_DOWNLOAD_BYTES,
    ): Promise<Buffer> {
      const normalizedKey = key.replace(/^\/+/, "");
      if (
        !normalizedKey ||
        normalizedKey.includes("..") ||
        normalizedKey.includes("\\") ||
        // eslint-disable-next-line no-control-regex
        /[\x00-\x1f\x7f]/.test(normalizedKey)
      ) {
        throw new Error(`Invalid R2 object key "${key}".`);
      }
      const res = (await s3Client.send(
        new GetObjectCommand({
          Bucket: bucketName,
          Key: normalizedKey,
        }),
        { abortSignal: AbortSignal.timeout(R2_DATA_TIMEOUT_MS) },
      )) as {
        ContentLength?: number;
        Body?: {
          destroy?: () => void;
          cancel?: () => Promise<unknown>;
          transformToByteArray?: () => Promise<Uint8Array>;
          [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
        };
      };

      const closeBody = async () => {
        if (!res.Body) return;
        try {
          if (typeof res.Body.destroy === "function") {
            res.Body.destroy();
          } else if (typeof res.Body.cancel === "function") {
            await res.Body.cancel().catch(() => {});
          }
        } catch {
          // best-effort cleanup
        }
      };

      if (
        typeof res.ContentLength === "number" &&
        res.ContentLength > maxBytes
      ) {
        await closeBody();
        throw new Error(
          `R2 object "${normalizedKey}" exceeds max download size (${res.ContentLength} > ${maxBytes} bytes).`,
        );
      }

      if (!res.Body) {
        throw new Error(`R2 object "${normalizedKey}" returned an empty body.`);
      }
      // Prefer streaming AsyncIterable to enforce maxBytes incrementally without unbounded RAM (S5-06)
      if (typeof res.Body[Symbol.asyncIterator] === "function") {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        try {
          for await (const chunk of res.Body as AsyncIterable<Uint8Array>) {
            const bufChunk = Buffer.from(chunk);
            totalBytes += bufChunk.byteLength;
            if (totalBytes > maxBytes) {
              await closeBody();
              throw new Error(
                `R2 object "${normalizedKey}" exceeds max download size (> ${maxBytes} bytes).`,
              );
            }
            chunks.push(bufChunk);
          }
          return Buffer.concat(chunks);
        } catch (err) {
          await closeBody();
          throw err;
        }
      }
      if (typeof res.Body.transformToByteArray === "function") {
        const bytes = await res.Body.transformToByteArray();
        if (bytes.byteLength > maxBytes) {
          throw new Error(
            `R2 object "${normalizedKey}" exceeds max download size (${bytes.byteLength} > ${maxBytes} bytes).`,
          );
        }
        return Buffer.from(bytes);
      }
      throw new Error(`R2 object "${normalizedKey}" body is not readable.`);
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
          Contents?: Array<{ Key?: string; Size?: number; LastModified?: Date }>;
          IsTruncated?: boolean;
          NextContinuationToken?: string;
        };

        for (const item of res.Contents ?? []) {
          if (typeof item.Key === "string" && item.Key.length > 0) {
            results.push({
              key: item.Key,
              size: typeof item.Size === "number" ? item.Size : 0,
              ...(item.LastModified instanceof Date
                ? { lastModified: item.LastModified }
                : {}),
            });
          }
        }
        continuationToken = res.IsTruncated
          ? res.NextContinuationToken
          : undefined;
      } while (continuationToken);

      return results;
    },
    async deleteObject(key: string): Promise<void> {
      const normalizedKey = key.replace(/^\/+/, "");
      if (!normalizedKey) {
        return;
      }
      await s3Client.send(
        new DeleteObjectCommand({
          Bucket: bucketName,
          Key: normalizedKey,
        }),
        { abortSignal: AbortSignal.timeout(R2_META_TIMEOUT_MS) },
      );
      logger.info("r2_object_deleted", {
        bucket: bucketName,
        key: normalizedKey,
      });
    },
  };
}
