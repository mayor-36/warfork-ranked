import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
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
  body: Buffer | Uint8Array;
}

export interface R2Uploader {
  readonly enabled: boolean;
  uploadDemo(params: UploadDemoParams): Promise<string | null>;
}

export interface S3ClientLike {
  send(command: PutObjectCommand): Promise<unknown>;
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

/**
 * Builds the canonical Cloudflare R2 object key for a demo file:
 * `demos/{gametype}/{YYYY}/{MM}/{demoFilename}` (UTC year and zero-padded UTC month).
 */
export function buildDemoR2Key(
  gametype: string,
  startedAt: Date | string,
  demoFilename: string,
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

  const safeFilename = (demoFilename.split(/[/\\]/).pop() ?? "").trim();
  if (
    safeFilename.length === 0 ||
    safeFilename === "." ||
    safeFilename === ".." ||
    safeFilename.startsWith(".") ||
    /[\0\r\n]/.test(safeFilename) ||
    !/^[A-Za-z0-9._-]+$/.test(safeFilename)
  ) {
    throw new Error(`Invalid demoFilename for R2 demo key: "${demoFilename}"`);
  }

  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");

  return `demos/${normalizedGametype}/${year}/${month}/${safeFilename}`;
}

/**
 * Creates a Cloudflare R2 demo uploader using the S3-compatible API.
 * When R2 is unconfigured (empty or `your_*` placeholders), returns a clean
 * no-op uploader that logs `r2_disabled_skipping_upload` and resolves to `null`.
 */
export function createR2Uploader(
  env: R2EnvInput,
  options: CreateR2UploaderOptions = {},
): R2Uploader {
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
      const key = buildDemoR2Key(
        params.gametype,
        params.startedAt,
        params.demoFilename,
      );
      const sanitizedFilename = sanitizeContentDispositionFilename(
        params.demoFilename,
      );

      const command = new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: params.body,
        ContentType: "application/octet-stream",
        ContentDisposition: `attachment; filename="${sanitizedFilename}"`,
      });

      await s3Client.send(command);

      logger.info("r2_demo_uploaded", {
        bucket: bucketName,
        key,
        sizeBytes: params.body.byteLength,
      });

      return key;
    },
  };
}
