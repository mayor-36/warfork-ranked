import { z } from "zod";
import { steamId64Schema } from "../schemas/matchLog.js";
import { stripWarforkColors } from "../warfork/colors.js";
import { isEnabledRegion, type EnabledRegionSlug } from "../warfork/regions.js";
import { normalizeCountryCode, type CountryCode } from "./countries.js";
import { normalizeTwitchInput, normalizeYoutubeInput } from "./socials.js";

export const PREFERRED_NAME_MAX_RAW_LENGTH = 64;
export const PREFERRED_NAME_MIN_VISIBLE_LENGTH = 1;
export const PREFERRED_NAME_MAX_VISIBLE_LENGTH = 32;

export function hasDisallowedPreferredNameChars(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (
      (cp >= 0x0000 && cp <= 0x001f) ||
      cp === 0x007f ||
      (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

function hasDisallowedMultilineControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      return true;
    }
  }
  return false;
}

export function validatePreferredName(
  raw: string | null | undefined,
): { raw: string | null; clean: string | null } {
  if (raw === null || raw === undefined) {
    return { raw: null, clean: null };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { raw: null, clean: null };
  }
  if (trimmed.length > PREFERRED_NAME_MAX_RAW_LENGTH) {
    throw new Error(
      `Preferred display name must be at most ${PREFERRED_NAME_MAX_RAW_LENGTH} characters (including color codes).`,
    );
  }
  if (hasDisallowedPreferredNameChars(trimmed)) {
    throw new Error(
      "Preferred display name contains disallowed control or invisible characters.",
    );
  }
  const clean = stripWarforkColors(trimmed).trim();
  if (
    clean.length < PREFERRED_NAME_MIN_VISIBLE_LENGTH ||
    clean.length > PREFERRED_NAME_MAX_VISIBLE_LENGTH
  ) {
    throw new Error(
      `Preferred display name must be ${PREFERRED_NAME_MIN_VISIBLE_LENGTH}–${PREFERRED_NAME_MAX_VISIBLE_LENGTH} visible characters after stripping ^0–^9 color codes.`,
    );
  }
  return { raw: trimmed, clean };
}

export interface ParsedPlayerProfileUpdate {
  countryCode: CountryCode | null;
  preferredNameRaw: string | null;
  preferredNameClean: string | null;
  twitchHandle: string | null;
  youtubeUrl: string | null;
  defaultRegion: EnabledRegionSlug | null;
}

export const playerProfileUpdateSchema = z
  .object({
    countryCode: z.string().nullable().optional(),
    preferredNameRaw: z.string().nullable().optional(),
    twitchInput: z.string().nullable().optional(),
    youtubeInput: z.string().nullable().optional(),
    defaultRegion: z.string().nullable().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const rawCountry = data.countryCode?.trim() ?? "";
    if (rawCountry.length > 0 && !normalizeCountryCode(rawCountry)) {
      ctx.addIssue({
        code: "custom",
        path: ["countryCode"],
        message: "Select a valid ISO country code.",
      });
    }

    try {
      validatePreferredName(data.preferredNameRaw);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        path: ["preferredNameRaw"],
        message: err instanceof Error ? err.message : "Invalid preferred display name.",
      });
    }

    try {
      normalizeTwitchInput(data.twitchInput);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        path: ["twitchInput"],
        message: err instanceof Error ? err.message : "Invalid Twitch link.",
      });
    }

    try {
      normalizeYoutubeInput(data.youtubeInput);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        path: ["youtubeInput"],
        message: err instanceof Error ? err.message : "Invalid YouTube link.",
      });
    }

    const rawRegion = data.defaultRegion?.trim().toLowerCase() ?? "";
    if (rawRegion.length > 0 && !isEnabledRegion(rawRegion)) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultRegion"],
        message: "Select a valid enabled region.",
      });
    }
  })
  .transform((data): ParsedPlayerProfileUpdate => {
    const rawCountry = data.countryCode?.trim() ?? "";
    const countryCode = rawCountry.length > 0 ? normalizeCountryCode(rawCountry) : null;
    const name = validatePreferredName(data.preferredNameRaw);
    const twitchHandle = normalizeTwitchInput(data.twitchInput);
    const youtubeUrl = normalizeYoutubeInput(data.youtubeInput);
    const rawRegion = data.defaultRegion?.trim().toLowerCase() ?? "";
    const defaultRegion =
      rawRegion.length > 0 && isEnabledRegion(rawRegion) ? rawRegion : null;

    return {
      countryCode,
      preferredNameRaw: name.raw,
      preferredNameClean: name.clean,
      twitchHandle,
      youtubeUrl,
      defaultRegion,
    };
  });

export type PlayerProfileUpdateInput = z.input<typeof playerProfileUpdateSchema>;

export const MATCH_REVIEW_REASONS = [
  "suspected_cheating",
  "win_trading",
  "bugged_match",
  "abusive_behavior",
  "other",
] as const;

export type MatchReviewReason = (typeof MATCH_REVIEW_REASONS)[number];

export const MATCH_REVIEW_REASON_LABELS: Readonly<
  Record<MatchReviewReason, string>
> = {
  suspected_cheating: "Suspected cheating",
  win_trading: "Win-trading / boosting",
  bugged_match: "Bugged match / wrong stats",
  abusive_behavior: "Abusive behavior / slurs",
  other: "Other",
};

export const MATCH_REVIEW_STATUSES = [
  "open",
  "resolved",
  "dismissed",
] as const;

export type MatchReviewStatus = (typeof MATCH_REVIEW_STATUSES)[number];

export const MATCH_REVIEW_DAILY_CAP = 5;

export const matchReviewFlagCreateSchema = z
  .object({
    reason: z.enum(MATCH_REVIEW_REASONS),
    details: z
      .string()
      .nullable()
      .optional()
      .transform((v) => {
        if (typeof v !== "string") return null;
        const normalized = v.replace(/\r\n/g, "\n").trim();
        return normalized.length === 0 ? null : normalized;
      })
      .refine(
        (v) => v === null || v.length <= 500,
        "Details must be at most 500 characters.",
      )
      .refine(
        (v) => v === null || !hasDisallowedMultilineControlChars(v),
        "Details contain disallowed control characters.",
      ),
  })
  .strict();

export type MatchReviewFlagCreateInput = z.input<
  typeof matchReviewFlagCreateSchema
>;
export type MatchReviewFlagCreate = z.output<
  typeof matchReviewFlagCreateSchema
>;

export const matchReviewFlagTriageSchema = z
  .object({
    action: z.enum(["resolve", "dismiss", "void_and_resolve"]),
    resolutionNote: z
      .string()
      .nullable()
      .optional()
      .transform((v) => {
        if (typeof v !== "string") return null;
        const normalized = v.replace(/\r\n/g, "\n").trim();
        return normalized.length === 0 ? null : normalized;
      })
      .refine(
        (v) => v === null || v.length <= 1000,
        "Resolution note must be at most 1000 characters.",
      )
      .refine(
        (v) => v === null || !hasDisallowedMultilineControlChars(v),
        "Resolution note contains disallowed control characters.",
      ),
  })
  .strict();

export type MatchReviewFlagTriageInput = z.input<
  typeof matchReviewFlagTriageSchema
>;
export type MatchReviewFlagTriage = z.output<
  typeof matchReviewFlagTriageSchema
>;

export const adminProfileClearSchema = z
  .object({
    steamId: steamId64Schema,
    clearPreferredName: z.boolean().default(false),
    clearCountry: z.boolean().default(false),
    clearSocials: z.boolean().default(false),
    clearDefaultRegion: z.boolean().default(false),
    clearAll: z.boolean().default(false),
    note: z
      .string()
      .trim()
      .max(500, "Note must be at most 500 characters.")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
  })
  .strict()
  .refine(
    (d) =>
      d.clearAll ||
      d.clearPreferredName ||
      d.clearCountry ||
      d.clearSocials ||
      d.clearDefaultRegion,
    "Select at least one profile field to clear.",
  );

export type AdminProfileClearInput = z.input<typeof adminProfileClearSchema>;
export type AdminProfileClear = z.output<typeof adminProfileClearSchema>;

export const adminDiscordUnlinkSchema = z
  .object({
    steamId: steamId64Schema,
    note: z
      .string()
      .trim()
      .max(500, "Note must be at most 500 characters.")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
  })
  .strict();

export type AdminDiscordUnlinkInput = z.input<typeof adminDiscordUnlinkSchema>;
export type AdminDiscordUnlink = z.output<typeof adminDiscordUnlinkSchema>;
