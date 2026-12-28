import { z } from "zod";
import { steamId64Schema } from "../schemas/matchLog.js";

export const CLIP_EXPORT_TIERS = ["1080p60", "1440p60", "2160p60"] as const;
export type ClipExportTier = (typeof CLIP_EXPORT_TIERS)[number];

export const CLIP_RENDER_TIERS = [
  "720p60",
  "1080p60",
  "1440p60",
  "2160p60",
] as const;
export type ClipRenderTier = (typeof CLIP_RENDER_TIERS)[number];

export const CLIP_CODECS = ["h264", "hevc"] as const;
export type ClipCodec = (typeof CLIP_CODECS)[number];

export const CLIP_PREVIEW_STATUSES = [
  "queued",
  "rendering",
  "ready",
  "failed",
  "pruned",
] as const;
export type ClipPreviewStatus = (typeof CLIP_PREVIEW_STATUSES)[number];

export const CLIP_EXPORT_STATUSES = [
  "queued",
  "rendering",
  "ready",
  "failed",
  "expired",
] as const;
export type ClipExportStatus = (typeof CLIP_EXPORT_STATUSES)[number];

export const CLIP_RENDER_JOB_KINDS = [
  "public_preview",
  "high_quality_export",
] as const;
export type ClipRenderJobKind = (typeof CLIP_RENDER_JOB_KINDS)[number];

export const CLIP_RENDER_JOB_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;
export type ClipRenderJobStatus = (typeof CLIP_RENDER_JOB_STATUSES)[number];

export const CLIP_FRAMING_SOURCES = [
  "demo_kills",
  "demo_kills_extended",
  "timestamp_fallback",
] as const;
export type ClipFramingSource = (typeof CLIP_FRAMING_SOURCES)[number];

export const CLIP_JOB_PRIORITIES = {
  publicPreview: 100,
  publicTimingEdit: 90,
  export1080p60: 50,
  export1440p60: 30,
  export2160p60: 10,
} as const;

/** 19 MiB target ceiling for Discord-ready 720p60 H.264 public clip dumps. */
export const CLIP_PUBLIC_PREVIEW_MAX_BYTES = 19_922_944;

export interface ClipMarkerEntry {
  timestampSeconds: number;
  demoSec: number;
  creatorSteamId: string;
  killCount: number;
  clientNum?: number;
  targetClientNum?: number;
}

export interface ClipCapturedKill {
  demoSec: number;
  mod: number;
  weapon: string;
  victim: string;
}

export type ClipNearbyEvent =
  | {
      type: "user_kill";
      demoSec: number;
      mod: number;
      weapon: string;
      victim: string;
    }
  | {
      type: "user_death";
      demoSec: number;
      mod: number;
      weapon: string;
      attacker: string;
    }
  | {
      type: "user_suicide";
      demoSec: number;
      mod: number;
      weapon: string;
    }
  | {
      type: "award";
      demoSec: number;
      text: string;
    };

export const SAFE_HUD_ASSET_FILENAME_REGEX =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.(pk3|hud)$/i;

export function isSafeHudAssetFilename(filename: string): boolean {
  if (!filename || filename !== filename.trim() || filename.length > 128) {
    return false;
  }
  if (
    filename.includes("..") ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0")
  ) {
    return false;
  }
  return SAFE_HUD_ASSET_FILENAME_REGEX.test(filename);
}

export const clipPermissionUpsertSchema = z
  .object({
    steamId: steamId64Schema,
    canIngameClip: z.boolean().default(false),
    allowedExportTiers: z
      .array(z.enum(CLIP_EXPORT_TIERS))
      .default([])
      .transform((tiers) => [...new Set(tiers)]),
    canExportAnyClip: z.boolean().default(false),
    dailyExportLimit: z
      .number()
      .int()
      .min(1, "Daily export limit must be at least 1")
      .max(100, "Daily export limit must be at most 100")
      .nullable()
      .optional()
      .transform((v) => (v === undefined ? null : v)),
    note: z
      .string()
      .trim()
      .max(500, "Note must be at most 500 characters")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
  })
  .strict();

export type ClipPermissionUpsertInput = z.input<
  typeof clipPermissionUpsertSchema
>;
export type ClipPermissionUpsert = z.output<typeof clipPermissionUpsertSchema>;

export const clipTimingUpdateSchema = z
  .object({
    startSec: z.number().finite().nonnegative().max(86_400),
    endSec: z.number().finite().positive().max(86_400),
  })
  .strict()
  .superRefine((data, ctx) => {
    const duration = data.endSec - data.startSec;
    if (duration < 1) {
      ctx.addIssue({
        code: "custom",
        path: ["endSec"],
        message: "Clip duration must be at least 1 second",
      });
    } else if (duration > 60) {
      ctx.addIssue({
        code: "custom",
        path: ["endSec"],
        message: "Clip duration must be at most 60 seconds",
      });
    }
  });

export type ClipTimingUpdateInput = z.input<typeof clipTimingUpdateSchema>;
export type ClipTimingUpdate = z.output<typeof clipTimingUpdateSchema>;

export const clipExportRequestSchema = z
  .object({
    tier: z.enum(CLIP_EXPORT_TIERS),
    presetId: z.number().int().positive().nullable().optional(),
    startSec: z.number().finite().nonnegative().max(86_400).optional(),
    endSec: z.number().finite().positive().max(86_400).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasStart = data.startSec !== undefined;
    const hasEnd = data.endSec !== undefined;
    if (hasStart !== hasEnd) {
      ctx.addIssue({
        code: "custom",
        path: [hasStart ? "endSec" : "startSec"],
        message: "Both startSec and endSec must be provided for custom timing",
      });
      return;
    }
    if (hasStart && hasEnd) {
      const duration = data.endSec! - data.startSec!;
      if (duration < 1 || duration > 60) {
        ctx.addIssue({
          code: "custom",
          path: ["endSec"],
          message: "Export clip duration must be between 1 and 60 seconds",
        });
      }
    }
  });

export type ClipExportRequestInput = z.input<typeof clipExportRequestSchema>;
export type ClipExportRequest = z.output<typeof clipExportRequestSchema>;
