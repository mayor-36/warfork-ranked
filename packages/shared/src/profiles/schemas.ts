import { z } from "zod";
import { steamId64Schema } from "../schemas/matchLog.js";
import { stripWarforkColors } from "../warfork/colors.js";
import { isEnabledRegion, type EnabledRegionSlug } from "../warfork/regions.js";
import {
  COUNTRY_HIDE_VALUE,
  normalizeCountryCode,
  type CountryCode,
} from "./countries.js";
import { normalizeTwitchInput, normalizeYoutubeInput } from "./socials.js";

export const PREFERRED_NAME_MAX_RAW_LENGTH = 64;
export const PREFERRED_NAME_MIN_VISIBLE_LENGTH = 1;
export const PREFERRED_NAME_MAX_VISIBLE_LENGTH = 32;

const DISALLOWED_UNICODE_CATEGORY_REGEX =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
const NON_ASCII_SPACE_REGEX = /(?! )\p{Zs}/u;
const DISALLOWED_COMBINING_MARK_REGEX = /(?:^\p{M}|\s\p{M}|\p{M}{3,})/u;
const DISALLOWED_MULTILINE_UNICODE_REGEX = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const HAS_VISIBLE_BASE_CHAR_REGEX = /[^\s\p{M}]/u;

const DISALLOWED_INVISIBLE_CODE_POINTS = new Set<number>([
  0x034f, // combining grapheme joiner
  0x115f, // hangul choseong filler
  0x1160, // hangul jungseong filler
  0x17b4, // khmer vowel inherent aq
  0x17b5, // khmer vowel inherent aa
  0x180e, // mongolian vowel separator
  0x2800, // braille pattern blank
  0x3164, // hangul filler
  0xffa0, // halfwidth hangul filler
]);

const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", {
  granularity: "grapheme",
});

const RESERVED_PREFERRED_NAMES = new Set<string>([
  "redacted",
  "deleted",
  "removed",
  "banned",
  "obscured",
  "anonymous",
  "admin",
  "administrator",
  "moderator",
  "staff",
  "system",
  "warfork ranked",
  "warforkranked",
]);

function isDisallowedInvisibleOrTagCodePoint(cp: number): boolean {
  return (
    DISALLOWED_INVISIBLE_CODE_POINTS.has(cp) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

export function countVisibleGraphemes(value: string): number {
  let count = 0;
  for (const _ of GRAPHEME_SEGMENTER.segment(value)) {
    count++;
  }
  return count;
}

export function normalizeNameForComparison(value: string): string {
  return stripWarforkColors(value)
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function isReservedPreferredName(clean: string): boolean {
  const core = clean
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^[\s[\](){}<>._-]+|[\s[\](){}<>._-]+$/g, "")
    .replace(/\s+/g, " ");
  return RESERVED_PREFERRED_NAMES.has(core);
}

export function hasDisallowedPreferredNameChars(value: string): boolean {
  if (
    DISALLOWED_UNICODE_CATEGORY_REGEX.test(value) ||
    NON_ASCII_SPACE_REGEX.test(value) ||
    DISALLOWED_COMBINING_MARK_REGEX.test(value)
  ) {
    return true;
  }
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isDisallowedInvisibleOrTagCodePoint(cp)) {
      return true;
    }
  }
  return false;
}

export function hasDisallowedMultilineControlChars(value: string): boolean {
  if (DISALLOWED_MULTILINE_UNICODE_REGEX.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      (code >= 127 && code <= 159)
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
      "Preferred display name contains disallowed control, invisible, or excessive combining characters.",
    );
  }
  const clean = stripWarforkColors(trimmed).trim();
  if (hasDisallowedPreferredNameChars(clean)) {
    throw new Error(
      "Preferred display name contains disallowed control, invisible, or excessive combining characters.",
    );
  }
  if (!HAS_VISIBLE_BASE_CHAR_REGEX.test(clean)) {
    throw new Error(
      `Preferred display name must be ${PREFERRED_NAME_MIN_VISIBLE_LENGTH}–${PREFERRED_NAME_MAX_VISIBLE_LENGTH} visible characters after stripping ^0–^9 color codes.`,
    );
  }
  const graphemeCount = countVisibleGraphemes(clean);
  if (
    graphemeCount < PREFERRED_NAME_MIN_VISIBLE_LENGTH ||
    graphemeCount > PREFERRED_NAME_MAX_VISIBLE_LENGTH
  ) {
    throw new Error(
      `Preferred display name must be ${PREFERRED_NAME_MIN_VISIBLE_LENGTH}–${PREFERRED_NAME_MAX_VISIBLE_LENGTH} visible characters after stripping ^0–^9 color codes.`,
    );
  }
  if (isReservedPreferredName(clean)) {
    throw new Error("That preferred display name is reserved.");
  }
  return { raw: trimmed, clean };
}

export interface ParsedPlayerProfileUpdate {
  countryCode: CountryCode | null;
  countryCodeOverridden: boolean;
  preferredNameRaw: string | null;
  preferredNameClean: string | null;
  twitchHandle: string | null;
  youtubeUrl: string | null;
  defaultRegion: EnabledRegionSlug | null;
}

export const playerProfileUpdateSchema = z
  .object({
    countryCode: z.string().max(16).nullable().optional(),
    preferredNameRaw: z.string().max(256).nullable().optional(),
    twitchInput: z.string().max(256).nullable().optional(),
    youtubeInput: z.string().max(256).nullable().optional(),
    defaultRegion: z.string().max(64).nullable().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const rawCountry = data.countryCode?.trim() ?? "";
    if (
      rawCountry.length > 0 &&
      rawCountry.toUpperCase() !== COUNTRY_HIDE_VALUE &&
      !normalizeCountryCode(rawCountry)
    ) {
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
    let countryCode: CountryCode | null = null;
    let countryCodeOverridden = false;
    if (rawCountry.length > 0) {
      if (rawCountry.toUpperCase() === COUNTRY_HIDE_VALUE) {
        countryCode = null;
        countryCodeOverridden = true;
      } else {
        countryCode = normalizeCountryCode(rawCountry);
        countryCodeOverridden = countryCode !== null;
      }
    }
    const name = validatePreferredName(data.preferredNameRaw);
    const twitchHandle = normalizeTwitchInput(data.twitchInput);
    const youtubeUrl = normalizeYoutubeInput(data.youtubeInput);
    const rawRegion = data.defaultRegion?.trim().toLowerCase() ?? "";
    const defaultRegion =
      rawRegion.length > 0 && isEnabledRegion(rawRegion) ? rawRegion : null;

    return {
      countryCode,
      countryCodeOverridden,
      preferredNameRaw: name.raw,
      preferredNameClean: name.clean,
      twitchHandle,
      youtubeUrl,
      defaultRegion,
    };
  });

export type PlayerProfileUpdateInput = z.input<typeof playerProfileUpdateSchema>;

export function normalizeSteamPersonaName(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    return null;
  }
  return cleaned.length > 64 ? cleaned.slice(0, 64).trim() : cleaned;
}

export const steamPlayerSummarySchema = z.object({
  steamid: z.string(),
  personaname: z.string().optional(),
  communityvisibilitystate: z.number().int().optional(),
  loccountrycode: z.string().optional(),
  avatarhash: z.string().optional(),
  avatar: z.string().optional(),
  avatarmedium: z.string().optional(),
  avatarfull: z.string().optional(),
});

export type SteamPlayerSummary = z.infer<typeof steamPlayerSummarySchema>;

export const steamPlayerSummariesResponseSchema = z.object({
  response: z.object({
    players: z.array(steamPlayerSummarySchema),
  }),
});

export type SteamPlayerSummariesResponse = z.infer<
  typeof steamPlayerSummariesResponseSchema
>;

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
    triggerRecalculate: z.boolean().default(false),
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
    lockSocials: z.boolean().default(false),
    lockProfile: z.boolean().default(false),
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
      d.clearDefaultRegion ||
      d.lockSocials ||
      d.lockProfile,
    "Select at least one profile field to clear or lock to apply.",
  );

export type AdminProfileClearInput = z.input<typeof adminProfileClearSchema>;
export type AdminProfileClear = z.output<typeof adminProfileClearSchema>;

export const adminProfileLocksSchema = z
  .object({
    steamId: steamId64Schema,
    lockSocials: z.boolean(),
    lockProfile: z.boolean(),
    note: z
      .string()
      .trim()
      .max(500, "Note must be at most 500 characters.")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
  })
  .strict();

export type AdminProfileLocksInput = z.input<typeof adminProfileLocksSchema>;
export type AdminProfileLocks = z.output<typeof adminProfileLocksSchema>;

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
