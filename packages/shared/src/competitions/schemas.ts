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
  CUP_CEREMONIAL_DM_DEFAULT_TIME_LIMIT,
  CUP_CEREMONIAL_DM_MAX_TIME_LIMIT,
  CUP_CEREMONIAL_DM_MIN_PLAYERS_GT_MAX,
  CUP_CEREMONIAL_DM_MIN_PLAYERS_GT_MIN,
  CUP_CEREMONIAL_DM_MIN_TIME_LIMIT,
  CUP_DEFAULT_CHECK_IN_MINUTES,
  CUP_DEFAULT_MAX_PLAYERS,
  CUP_DEFAULT_MIN_PLAYERS,
  CUP_FORMATS,
  CUP_GRAND_FINAL_MODES,
  CUP_MAX_CHECK_IN_MINUTES,
  CUP_MAX_MAPPOOL_SIZE,
  CUP_MAX_PLAYERS_LIMIT,
  CUP_MIN_CHECK_IN_MINUTES,
  CUP_MIN_MAPPOOL_SIZE,
  CUP_MIN_PLAYERS_LIMIT,
  CUP_SEEDING_MODES,
  CUP_VETO_MODES,
  CUP_VETO_VENUES,
  CUP_VOD_CODECS,
  CUP_VOD_POV_MODES,
  CUP_VOD_TIERS,
  EXTERNAL_VOD_ALLOWED_HOST_SET,
  getSuperRegionForRegion,
  validateCompetitionRegions,
  type CupBestOf,
} from "./constants.js";
import { maxRequiredMapsForCup } from "./bracket.js";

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

export const bestOfValueSchema = z.union([
  z.literal(1),
  z.literal(3),
  z.literal(5),
  z.literal(7),
]);
const bestOfNullableSchema = bestOfValueSchema.nullable();

const competitionMapSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    COMPETITION_MAP_SLUG_REGEX,
    "Map slug must be 1-64 lowercase alphanumeric, underscore, or hyphen characters",
  );

const mapSlugNullableCreateSchema = z
  .string()
  .trim()
  .toLowerCase()
  .nullable()
  .optional()
  .transform((v) => (!v || v.length === 0 ? null : v))
  .refine(
    (v) => v === null || COMPETITION_MAP_SLUG_REGEX.test(v),
    "Map slug must be 1-64 lowercase alphanumeric, underscore, or hyphen characters",
  );

const mapSlugNullableUpdateSchema = z
  .string()
  .trim()
  .toLowerCase()
  .nullable()
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    return !v || v.length === 0 ? null : v;
  })
  .refine(
    (v) => v === undefined || v === null || COMPETITION_MAP_SLUG_REGEX.test(v),
    "Map slug must be 1-64 lowercase alphanumeric, underscore, or hyphen characters",
  );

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
  .transform((slugs) => dedupeStrings(slugs).sort((a, b) => a.localeCompare(b)))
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
    grandFinalMode: z.enum(CUP_GRAND_FINAL_MODES).default("bracket_reset"),
    bestOfRules: cupBestOfRulesSchema.default(() =>
      createDefaultCupBestOfRules(3),
    ),
    autoProvisionServers: z.boolean().default(true),
    ceremonialDmEnabled: z.boolean().default(false),
    ceremonialDmDeterminesSeeding: z.boolean().default(false),
    ceremonialDmMap: mapSlugNullableCreateSchema,
    ceremonialDmTimeLimitMin: z
      .number()
      .int()
      .min(CUP_CEREMONIAL_DM_MIN_TIME_LIMIT)
      .max(CUP_CEREMONIAL_DM_MAX_TIME_LIMIT)
      .default(CUP_CEREMONIAL_DM_DEFAULT_TIME_LIMIT),
    ceremonialDmMinPlayersGt: z
      .number()
      .int()
      .min(CUP_CEREMONIAL_DM_MIN_PLAYERS_GT_MIN)
      .max(CUP_CEREMONIAL_DM_MIN_PLAYERS_GT_MAX)
      .nullable()
      .optional()
      .default(null),
    vetoMode: z.enum(CUP_VETO_MODES).default("none"),
    vetoVenue: z.enum(CUP_VETO_VENUES).default("either"),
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
    if (
      data.format === "double_elim" &&
      data.grandFinalMode === "upper_advantage"
    ) {
      const gfBestOf =
        data.bestOfRules.grandFinal ?? data.bestOfRules.defaultBestOf;
      if (gfBestOf < 3) {
        ctx.addIssue({
          code: "custom",
          path: ["grandFinalMode"],
          message:
            "1-map advantage Grand Final requires Grand Final Best-Of of at least 3 (Bo3, Bo5, or Bo7)",
        });
      }
    }
    if (data.ceremonialDmDeterminesSeeding && !data.ceremonialDmEnabled) {
      ctx.addIssue({
        code: "custom",
        path: ["ceremonialDmDeterminesSeeding"],
        message:
          "Ceremonial DM seeding requires Ceremonial DM to be enabled",
      });
    }
    if (data.ceremonialDmMinPlayersGt !== null && !data.ceremonialDmEnabled) {
      ctx.addIssue({
        code: "custom",
        path: ["ceremonialDmMinPlayersGt"],
        message:
          "Ceremonial DM player threshold requires Ceremonial DM to be enabled",
      });
    }
    if (
      data.ceremonialDmMinPlayersGt !== null &&
      data.ceremonialDmMinPlayersGt >= data.maxPlayers
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["ceremonialDmMinPlayersGt"],
        message:
          "Ceremonial DM player threshold must be less than maxPlayers",
      });
    }
    if (data.vetoMode !== "none") {
      const requiredMaps = maxRequiredMapsForCup(
        data.format,
        data.grandFinalMode,
        data.bestOfRules,
      );
      if (data.mappoolSlugs.length < requiredMaps) {
        ctx.addIssue({
          code: "custom",
          path: ["mappoolSlugs"],
          message: `Map veto requires at least ${requiredMaps} unique maps in the mappool for the configured series lengths`,
        });
      }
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
    grandFinalMode: z.enum(CUP_GRAND_FINAL_MODES).optional(),
    bestOfRules: cupBestOfRulesSchema.optional(),
    autoProvisionServers: z.boolean().optional(),
    ceremonialDmEnabled: z.boolean().optional(),
    ceremonialDmDeterminesSeeding: z.boolean().optional(),
    ceremonialDmMap: mapSlugNullableUpdateSchema,
    ceremonialDmTimeLimitMin: z
      .number()
      .int()
      .min(CUP_CEREMONIAL_DM_MIN_TIME_LIMIT)
      .max(CUP_CEREMONIAL_DM_MAX_TIME_LIMIT)
      .optional(),
    ceremonialDmMinPlayersGt: z
      .number()
      .int()
      .min(CUP_CEREMONIAL_DM_MIN_PLAYERS_GT_MIN)
      .max(CUP_CEREMONIAL_DM_MIN_PLAYERS_GT_MAX)
      .nullable()
      .optional(),
    vetoMode: z.enum(CUP_VETO_MODES).optional(),
    vetoVenue: z.enum(CUP_VETO_VENUES).optional(),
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
    if (
      data.format === "double_elim" &&
      data.grandFinalMode === "upper_advantage" &&
      data.bestOfRules !== undefined
    ) {
      const gfBestOf =
        data.bestOfRules.grandFinal ?? data.bestOfRules.defaultBestOf;
      if (gfBestOf < 3) {
        ctx.addIssue({
          code: "custom",
          path: ["grandFinalMode"],
          message:
            "1-map advantage Grand Final requires Grand Final Best-Of of at least 3 (Bo3, Bo5, or Bo7)",
        });
      }
    }
    if (
      data.ceremonialDmDeterminesSeeding === true &&
      data.ceremonialDmEnabled === false
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["ceremonialDmDeterminesSeeding"],
        message:
          "Ceremonial DM seeding requires Ceremonial DM to be enabled",
      });
    }
    if (
      data.ceremonialDmMinPlayersGt !== undefined &&
      data.ceremonialDmMinPlayersGt !== null &&
      data.ceremonialDmEnabled === false
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["ceremonialDmMinPlayersGt"],
        message:
          "Ceremonial DM player threshold requires Ceremonial DM to be enabled",
      });
    }
    if (
      data.ceremonialDmMinPlayersGt !== undefined &&
      data.ceremonialDmMinPlayersGt !== null &&
      data.maxPlayers !== undefined &&
      data.ceremonialDmMinPlayersGt >= data.maxPlayers
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["ceremonialDmMinPlayersGt"],
        message:
          "Ceremonial DM player threshold must be less than maxPlayers",
      });
    }
    if (
      data.vetoMode !== undefined &&
      data.vetoMode !== "none" &&
      data.format !== undefined &&
      data.bestOfRules !== undefined &&
      data.mappoolSlugs !== undefined
    ) {
      const requiredMaps = maxRequiredMapsForCup(
        data.format,
        data.grandFinalMode ?? "bracket_reset",
        data.bestOfRules,
      );
      if (data.mappoolSlugs.length < requiredMaps) {
        ctx.addIssue({
          code: "custom",
          path: ["mappoolSlugs"],
          message: `Map veto requires at least ${requiredMaps} unique maps in the mappool for the configured series lengths`,
        });
      }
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
    gameNumber: z.number().int().min(1).max(7).optional(),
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
      games: z.array(cupManualGameScoreSchema).min(1).max(7),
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
    initialMapSlug: mapSlugNullableUpdateSchema,
    bestOf: bestOfValueSchema.optional(),
    player1MapAdvantage: z.union([z.literal(0), z.literal(1)]).optional(),
    vetoMode: z.enum(CUP_VETO_MODES).optional(),
    vetoVenue: z.enum(CUP_VETO_VENUES).optional(),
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

export const botInternalCeremonialDmProvisionSchema = z
  .object({
    competitionId: z.number().int().positive(),
    regions: competitionRegionsArraySchema,
    mapSlug: competitionMapSlugSchema,
    timeLimitMin: z
      .number()
      .int()
      .min(CUP_CEREMONIAL_DM_MIN_TIME_LIMIT)
      .max(CUP_CEREMONIAL_DM_MAX_TIME_LIMIT)
      .default(CUP_CEREMONIAL_DM_DEFAULT_TIME_LIMIT),
    competitionTitle: competitionTitleSchema,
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

export type BotInternalCeremonialDmProvisionInput = z.input<
  typeof botInternalCeremonialDmProvisionSchema
>;
export type BotInternalCeremonialDmProvision = z.output<
  typeof botInternalCeremonialDmProvisionSchema
>;

export const cupVetoStepRecordSchema = z
  .object({
    stepIndex: z.number().int().min(0),
    action: z.enum(["ban", "pick", "decider"]),
    actor: z.enum(["A", "B", "auto"]),
    actorSteamId: steamId64Schema.nullable(),
    mapSlug: competitionMapSlugSchema,
    at: z.union([z.string().min(1).max(64), z.number().int().nonnegative()]).optional(),
  })
  .strict();

export const internalVetoEventSchema = z
  .discriminatedUnion("eventType", [
    z
      .object({
        eventType: z.literal("veto_started"),
        cupMatchId: z.number().int().positive(),
        coinTossWinnerSteamId: steamId64Schema,
        firstActorSteamId: steamId64Schema,
        secondActorSteamId: steamId64Schema,
        occurredAt: z
          .union([
            z.string().datetime({ offset: true }),
            z.number().int().positive(),
          ])
          .optional(),
      })
      .strict(),
    z
      .object({
        eventType: z.literal("veto_completed"),
        cupMatchId: z.number().int().positive(),
        coinTossWinnerSteamId: steamId64Schema,
        firstActorSteamId: steamId64Schema,
        secondActorSteamId: steamId64Schema,
        steps: z.array(cupVetoStepRecordSchema).min(1).max(CUP_MAX_MAPPOOL_SIZE),
        pickedMaps: z.array(competitionMapSlugSchema).min(1).max(7),
        bannedMaps: z
          .array(competitionMapSlugSchema)
          .max(CUP_MAX_MAPPOOL_SIZE)
          .default([]),
        occurredAt: z
          .union([
            z.string().datetime({ offset: true }),
            z.number().int().positive(),
          ])
          .optional(),
      })
      .strict(),
  ])
  .superRefine((data, ctx) => {
    if (data.firstActorSteamId === data.secondActorSteamId) {
      ctx.addIssue({
        code: "custom",
        path: ["secondActorSteamId"],
        message: "firstActorSteamId and secondActorSteamId must be distinct",
      });
    }
    if (
      data.coinTossWinnerSteamId !== data.firstActorSteamId &&
      data.coinTossWinnerSteamId !== data.secondActorSteamId
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["coinTossWinnerSteamId"],
        message:
          "coinTossWinnerSteamId must match either firstActorSteamId or secondActorSteamId",
      });
    }
  });

export type InternalVetoEventInput = z.input<typeof internalVetoEventSchema>;
export type InternalVetoEvent = z.output<typeof internalVetoEventSchema>;

export const ceremonialDmManualEntrySchema = z
  .object({
    steamId: steamId64Schema,
    score: z.number().int().min(-1000).max(99999),
    frags: z.number().int().min(-1000).max(99999).optional(),
    deaths: z.number().int().min(0).max(99999).default(0),
    suicides: z.number().int().min(0).max(99999).default(0),
    damageGiven: z.number().int().min(0).max(9_999_999).default(0),
  })
  .strict();

export const ceremonialDmManualResultSchema = z
  .discriminatedUnion("mode", [
    z
      .object({
        mode: z.literal("manual_score"),
        entries: z
          .array(ceremonialDmManualEntrySchema)
          .min(1)
          .max(CUP_MAX_PLAYERS_LIMIT),
        adminNote: optionalAdminNoteSchema,
      })
      .strict(),
    z
      .object({
        mode: z.literal("link_match"),
        matchId: z.number().int().positive(),
        adminNote: optionalAdminNoteSchema,
      })
      .strict(),
    z
      .object({
        mode: z.literal("skip"),
        adminNote: optionalAdminNoteSchema,
      })
      .strict(),
  ])
  .superRefine((data, ctx) => {
    if (data.mode === "manual_score") {
      const seen = new Set<string>();
      for (let i = 0; i < data.entries.length; i++) {
        const sid = data.entries[i]!.steamId;
        if (seen.has(sid)) {
          ctx.addIssue({
            code: "custom",
            path: ["entries", i, "steamId"],
            message: `Duplicate SteamID64 "${sid}" in Ceremonial DM manual standings`,
          });
        }
        seen.add(sid);
      }
    }
  });

export type CeremonialDmManualResultInput = z.input<
  typeof ceremonialDmManualResultSchema
>;
export type CeremonialDmManualResult = z.output<
  typeof ceremonialDmManualResultSchema
>;

export const internalServerMapsSyncSchema = z
  .object({
    maps: z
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
      .max(500)
      .transform((arr) => dedupeStrings(arr).sort((a, b) => a.localeCompare(b))),
  })
  .strict();

export type InternalServerMapsSyncInput = z.input<
  typeof internalServerMapsSyncSchema
>;
export type InternalServerMapsSync = z.output<
  typeof internalServerMapsSyncSchema
>;
