import { z } from "zod";
import { steamId64Schema } from "../schemas/matchLog.js";
import { REGIONS } from "../warfork/regions.js";
import {
  COMPETITION_MAP_SLUG_REGEX,
  COMPETITION_POOL_SLUG_REGEX,
  COMPETITION_RESERVED_SLUG_SET,
  COMPETITION_SLUG_REGEX,
  COMPETITION_STATUSES,
  COMPETITION_SUPER_REGIONS,
  COMPETITION_TYPES,
  CUP_DEFAULT_CHECK_IN_MINUTES,
  CUP_DEFAULT_MAX_PLAYERS,
  CUP_DEFAULT_MIN_PLAYERS,
  CUP_FORMATS,
  CUP_MAX_CHECK_IN_MINUTES,
  CUP_MAX_MAPPOOL_SIZE,
  CUP_MAX_PLAYERS_LIMIT,
  CUP_MIN_CHECK_IN_MINUTES,
  CUP_MIN_MAPPOOL_SIZE,
  CUP_MIN_PLAYERS_LIMIT,
  CUP_SEEDING_MODES,
  CUP_VOD_CODECS,
  CUP_VOD_POV_MODES,
  CUP_VOD_TIERS,
  EXTERNAL_VOD_ALLOWED_HOST_SET,
  getSuperRegionForRegion,
  validateCompetitionRegions,
  type CupBestOf,
} from "./constants.js";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

function dedupeStrings<T extends string>(items: readonly T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export const competitionSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    COMPETITION_SLUG_REGEX,
    "Competition slug must be 3-48 lowercase alphanumeric or hyphen characters starting with a-z or 0-9",
  )
  .refine(
    (val) => !COMPETITION_RESERVED_SLUG_SET.has(val),
    "Competition slug is reserved",
  );

export const competitionPoolSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    COMPETITION_POOL_SLUG_REGEX,
    "Pool slug must be 1-48 lowercase alphanumeric, '_' or '-' characters starting with a-z or 0-9",
  );

const bestOfValueSchema = z.union([z.literal(1), z.literal(3), z.literal(5)]);
const bestOfNullableSchema = bestOfValueSchema.nullable();

export const cupBestOfRulesSchema = z
  .object({
    defaultBestOf: bestOfValueSchema.default(3),
    quarterFinals: bestOfNullableSchema.optional().default(null),
    semiFinals: bestOfNullableSchema.optional().default(null),
    thirdPlace: bestOfNullableSchema.optional().default(null),
    winnersSemiFinals: bestOfNullableSchema.optional().default(null),
    winnersFinal: bestOfNullableSchema.optional().default(null),
    losersEarly: bestOfNullableSchema.optional().default(null),
    losersSemiFinal: bestOfNullableSchema.optional().default(null),
    losersFinal: bestOfNullableSchema.optional().default(null),
    grandFinal: bestOfNullableSchema.optional().default(null),
    grandFinalReset: bestOfNullableSchema.optional().default(null),
  })
  .strict();

export type CupBestOfRulesInput = z.input<typeof cupBestOfRulesSchema>;
export type CupBestOfRules = z.output<typeof cupBestOfRulesSchema>;

export function createDefaultCupBestOfRules(
  defaultBestOf: CupBestOf = 3,
): CupBestOfRules {
  return {
    defaultBestOf,
    quarterFinals: null,
    semiFinals: null,
    thirdPlace: null,
    winnersSemiFinals: null,
    winnersFinal: null,
    losersEarly: null,
    losersSemiFinal: null,
    losersFinal: null,
    grandFinal: null,
    grandFinalReset: null,
  };
}

export const externalVodUrlSchema = z
  .string()
  .trim()
  .min(1, "External VOD URL cannot be empty")
  .max(500, "External VOD URL must be at most 500 characters")
  .refine((val) => {
    if (hasControlChars(val) || /\s/.test(val)) {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(val);
    } catch {
      return false;
    }
    if (parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return false;
    }
    return EXTERNAL_VOD_ALLOWED_HOST_SET.has(parsed.hostname.toLowerCase());
  }, "External VOD URL must be an https:// link on YouTube, Twitch, or Vimeo");

export const competitionMappoolSlugsSchema = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        COMPETITION_MAP_SLUG_REGEX,
        "Map slug must be 1-64 lowercase alphanumeric, underscore, or hyphen characters",
      ),
  )
  .transform((slugs) => dedupeStrings(slugs))
  .refine(
    (slugs) => slugs.length >= CUP_MIN_MAPPOOL_SIZE,
    `At least ${CUP_MIN_MAPPOOL_SIZE} map is required`,
  )
  .refine(
    (slugs) => slugs.length <= CUP_MAX_MAPPOOL_SIZE,
    `At most ${CUP_MAX_MAPPOOL_SIZE} unique maps are allowed`,
  );

const competitionRegionsArraySchema = z
  .array(z.enum(REGIONS))
  .min(1, "At least one region must be selected")
  .max(3, "At most 3 regions may be selected")
  .transform((regions) => dedupeStrings(regions));

const competitionTitleSchema = z
  .string()
  .trim()
  .min(3, "Title must be at least 3 characters")
  .max(100, "Title must be at most 100 characters")
  .refine(
    (val) => !hasControlChars(val),
    "Title contains disallowed control characters",
  );

const competitionDescriptionSchema = z
  .string()
  .trim()
  .max(4000, "Description must be at most 4000 characters")
  .nullable()
  .optional()
  .transform((v) => (!v || v.length === 0 ? null : v));

export const createCupCompetitionSchema = z
  .object({
    slug: competitionSlugSchema,
    title: competitionTitleSchema,
    description: competitionDescriptionSchema,
    format: z.enum(CUP_FORMATS),
    superRegion: z.enum(COMPETITION_SUPER_REGIONS),
    regions: competitionRegionsArraySchema,
    mappoolSlugs: competitionMappoolSlugsSchema,
    startsAt: z.string().datetime({ offset: true }),
    checkInMinutes: z
      .number()
      .int()
      .min(CUP_MIN_CHECK_IN_MINUTES)
      .max(CUP_MAX_CHECK_IN_MINUTES)
      .default(CUP_DEFAULT_CHECK_IN_MINUTES),
    minPlayers: z
      .number()
      .int()
      .min(CUP_MIN_PLAYERS_LIMIT)
      .max(CUP_MAX_PLAYERS_LIMIT)
      .default(CUP_DEFAULT_MIN_PLAYERS),
    maxPlayers: z
      .number()
      .int()
      .min(CUP_MIN_PLAYERS_LIMIT)
      .max(CUP_MAX_PLAYERS_LIMIT)
      .default(CUP_DEFAULT_MAX_PLAYERS),
    seedingMode: z.enum(CUP_SEEDING_MODES).default("auto_ordinal"),
    allowAnyMapAutoPull: z.boolean().default(false),
    hasThirdPlaceMatch: z.boolean().default(false),
    grandFinalReset: z.boolean().default(true),
    bestOfRules: cupBestOfRulesSchema.default(() =>
      createDefaultCupBestOfRules(3),
    ),
    autoProvisionServers: z.boolean().default(true),
  })
  .strict()
  .superRefine((data, ctx) => {
    const regionCheck = validateCompetitionRegions(
      data.superRegion,
      data.regions,
    );
    if (!regionCheck.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["regions"],
        message: regionCheck.error,
      });
    }
    if (data.minPlayers > data.maxPlayers) {
      ctx.addIssue({
        code: "custom",
        path: ["minPlayers"],
        message: "minPlayers cannot exceed maxPlayers",
      });
    }
    if (data.format === "double_elim" && data.hasThirdPlaceMatch) {
      ctx.addIssue({
        code: "custom",
        path: ["hasThirdPlaceMatch"],
        message:
          "3rd-place decider match is only available for single elimination cups",
      });
    }
  });

export type CreateCupCompetitionInput = z.input<
  typeof createCupCompetitionSchema
>;
export type CreateCupCompetition = z.output<typeof createCupCompetitionSchema>;

export const updateCupCompetitionSchema = z
  .object({
    title: competitionTitleSchema.optional(),
    description: competitionDescriptionSchema,
    status: z.enum(COMPETITION_STATUSES).optional(),
    format: z.enum(CUP_FORMATS).optional(),
    superRegion: z.enum(COMPETITION_SUPER_REGIONS).optional(),
    regions: competitionRegionsArraySchema.optional(),
    mappoolSlugs: competitionMappoolSlugsSchema.optional(),
    startsAt: z.string().datetime({ offset: true }).optional(),
    checkInMinutes: z
      .number()
      .int()
      .min(CUP_MIN_CHECK_IN_MINUTES)
      .max(CUP_MAX_CHECK_IN_MINUTES)
      .optional(),
    minPlayers: z
      .number()
      .int()
      .min(CUP_MIN_PLAYERS_LIMIT)
      .max(CUP_MAX_PLAYERS_LIMIT)
      .optional(),
    maxPlayers: z
      .number()
      .int()
      .min(CUP_MIN_PLAYERS_LIMIT)
      .max(CUP_MAX_PLAYERS_LIMIT)
      .optional(),
    seedingMode: z.enum(CUP_SEEDING_MODES).optional(),
    allowAnyMapAutoPull: z.boolean().optional(),
    hasThirdPlaceMatch: z.boolean().optional(),
    grandFinalReset: z.boolean().optional(),
    bestOfRules: cupBestOfRulesSchema.optional(),
    autoProvisionServers: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasSuper = data.superRegion !== undefined;
    const hasRegions = data.regions !== undefined;
    if (hasSuper !== hasRegions) {
      ctx.addIssue({
        code: "custom",
        path: [hasSuper ? "regions" : "superRegion"],
        message:
          "Both superRegion and regions must be provided together when updating regions",
      });
    } else if (hasSuper && hasRegions) {
      const regionCheck = validateCompetitionRegions(
        data.superRegion!,
        data.regions!,
      );
      if (!regionCheck.ok) {
        ctx.addIssue({
          code: "custom",
          path: ["regions"],
          message: regionCheck.error,
        });
      }
    }
    if (
      data.minPlayers !== undefined &&
      data.maxPlayers !== undefined &&
      data.minPlayers > data.maxPlayers
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["minPlayers"],
        message: "minPlayers cannot exceed maxPlayers",
      });
    }
    if (data.format === "double_elim" && data.hasThirdPlaceMatch === true) {
      ctx.addIssue({
        code: "custom",
        path: ["hasThirdPlaceMatch"],
        message:
          "3rd-place decider match is only available for single elimination cups",
      });
    }
  });

export type UpdateCupCompetitionInput = z.input<
  typeof updateCupCompetitionSchema
>;
export type UpdateCupCompetition = z.output<typeof updateCupCompetitionSchema>;

const optionalAdminNoteSchema = z
  .string()
  .trim()
  .max(500, "Admin note must be at most 500 characters")
  .nullable()
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    return !v || v.length === 0 ? null : v;
  });

export const cupManualGameScoreSchema = z
  .object({
    gameNumber: z.number().int().min(1).max(5).optional(),
    mapName: z
      .string()
      .trim()
      .toLowerCase()
      .regex(COMPETITION_MAP_SLUG_REGEX, "Invalid map slug")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
    player1Score: z.number().int().min(-100).max(9999).nullable().default(null),
    player2Score: z.number().int().min(-100).max(9999).nullable().default(null),
    winnerSlot: z.union([z.literal(1), z.literal(2)]),
    forfeit: z.boolean().default(false),
  })
  .strict();

export const cupManualResultSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("manual_score"),
      cupMatchId: z.number().int().positive(),
      games: z.array(cupManualGameScoreSchema).min(1).max(5),
      adminNote: optionalAdminNoteSchema,
      confirmCascadeReset: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      mode: z.literal("link_match"),
      cupMatchId: z.number().int().positive(),
      matchId: z.number().int().positive(),
      adminNote: optionalAdminNoteSchema,
      confirmCascadeReset: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      mode: z.literal("unlink_game"),
      cupMatchId: z.number().int().positive(),
      cupMatchGameId: z.number().int().positive(),
      adminNote: optionalAdminNoteSchema,
      confirmCascadeReset: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      mode: z.literal("walkover"),
      cupMatchId: z.number().int().positive(),
      winnerSlot: z.union([z.literal(1), z.literal(2)]),
      adminNote: optionalAdminNoteSchema,
      confirmCascadeReset: z.boolean().default(false),
    })
    .strict(),
]);

export type CupManualResultInput = z.input<typeof cupManualResultSchema>;
export type CupManualResult = z.output<typeof cupManualResultSchema>;

export const cupVodRequestSchema = z
  .object({
    cupMatchId: z.number().int().positive(),
    povMode: z.enum(CUP_VOD_POV_MODES),
    tier: z.enum(CUP_VOD_TIERS).default("720p60"),
    codec: z.enum(CUP_VOD_CODECS).optional(),
    presetId: z.number().int().positive().nullable().optional().default(null),
    includeTitleCards: z.boolean().default(true),
  })
  .strict()
  .transform((data) => ({
    ...data,
    codec: data.codec ?? (data.tier === "1080p60" ? "hevc" : "h264"),
  }));

export type CupVodRequestInput = z.input<typeof cupVodRequestSchema>;
export type CupVodRequest = z.output<typeof cupVodRequestSchema>;

export const competitionHostPermissionUpsertSchema = z
  .object({
    steamId: steamId64Schema,
    allowedTypes: z
      .array(z.enum(COMPETITION_TYPES))
      .min(1, "At least one competition type is required")
      .transform((types) => dedupeStrings(types))
      .default(["cup"]),
    isActive: z.boolean().default(true),
    maxActiveCompetitions: z.number().int().min(1).max(50).default(3),
    note: z
      .string()
      .trim()
      .max(500, "Note must be at most 500 characters")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
  })
  .strict();

export type CompetitionHostPermissionUpsertInput = z.input<
  typeof competitionHostPermissionUpsertSchema
>;
export type CompetitionHostPermissionUpsert = z.output<
  typeof competitionHostPermissionUpsertSchema
>;

export const botInternalCompetitionProvisionSchema = z
  .object({
    competitionId: z.number().int().positive(),
    cupMatchId: z.number().int().positive(),
    poolSlug: competitionPoolSlugSchema,
    regions: competitionRegionsArraySchema,
    mappoolSlugs: competitionMappoolSlugsSchema,
    playerNames: z.tuple([
      z.string().trim().min(1, "Player 1 name is required").max(64),
      z.string().trim().min(1, "Player 2 name is required").max(64),
    ]),
    reservedServerIds: z
      .array(z.number().int().positive())
      .max(100)
      .default([]),
  })
  .strict()
  .superRefine((data, ctx) => {
    const first = data.regions[0];
    if (!first) {
      return;
    }
    const superRegion = getSuperRegionForRegion(first);
    const check = validateCompetitionRegions(superRegion, data.regions);
    if (!check.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["regions"],
        message: check.error,
      });
    }
  });

export type BotInternalCompetitionProvisionInput = z.input<
  typeof botInternalCompetitionProvisionSchema
>;
export type BotInternalCompetitionProvision = z.output<
  typeof botInternalCompetitionProvisionSchema
>;
