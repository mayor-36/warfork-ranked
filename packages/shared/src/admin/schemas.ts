import { z } from "zod";
import {
  MAX_MATCH_WALL_CLOCK_SECONDS,
  matchLogSchema,
  steamId64Schema,
  type MatchLog,
} from "../schemas/matchLog.js";
import { REQUIRED_RANKED_DUEL_TIMELIMIT_SECONDS } from "../rating/openskill.js";
import {
  COMPETITION_POOL_SLUG_REGEX,
  CUP_CEREMONIAL_DM_MAX_TIME_LIMIT,
  CUP_CEREMONIAL_DM_MIN_TIME_LIMIT,
} from "../competitions/constants.js";
import {
  SLUR_CATEGORIES,
  SLUR_MATCH_MODES,
} from "../moderation/slurs.js";
import { ADMIN_ROLES } from "./rbac.js";

const SAFE_MAP_SLUG_REGEX = /^[a-z0-9_-]{1,64}$/;
const SAFE_GAMETYPE_REGEX = /^[a-z0-9_-]{1,32}$/;
const SAFE_SERVER_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,63}$/;
function hasControlOrInjectionChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code < 32 ||
      code === 127 ||
      code === 59 || // ';'
      code === 36 || // '$'
      code === 34 // '"'
    ) {
      return true;
    }
  }
  return false;
}

export const mapUpsertSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        SAFE_MAP_SLUG_REGEX,
        "Map slug must be 1-64 lowercase alphanumeric, underscore, or hyphen characters",
      ),
    displayName: z
      .string()
      .trim()
      .toLowerCase()
      .min(1, "Display name is required")
      .max(120, "Display name must be at most 120 characters"),
    author: z
      .string()
      .trim()
      .max(120, "Author must be at most 120 characters")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
    gametypes: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(SAFE_GAMETYPE_REGEX, "Invalid gametype slug"),
      )
      .min(1, "At least one gametype is required")
      .max(16)
      .default(["duel"]),
    isStock: z.boolean().default(false),
    isActive: z.boolean().default(true),
    notes: z
      .string()
      .trim()
      .max(1000, "Notes must be at most 1000 characters")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
  })
  .strict();

export type MapUpsertInput = z.input<typeof mapUpsertSchema>;
export type MapUpsert = z.output<typeof mapUpsertSchema>;

export const adminUserUpsertSchema = z
  .object({
    steamId: steamId64Schema,
    role: z.enum(ADMIN_ROLES),
    label: z
      .string()
      .trim()
      .max(120, "Label must be at most 120 characters")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
    isActive: z.boolean().default(true),
  })
  .strict();

export type AdminUserUpsertInput = z.input<typeof adminUserUpsertSchema>;
export type AdminUserUpsert = z.output<typeof adminUserUpsertSchema>;

export const matchModerationSchema = z
  .object({
    action: z.enum(["void", "restore", "hide", "unhide", "note"]),
    adminNote: z
      .string()
      .trim()
      .max(500, "Admin note must be at most 500 characters")
      .nullable()
      .optional()
      .transform((v) => {
        if (v === undefined) return undefined;
        return !v || v.length === 0 ? null : v;
      }),
  })
  .strict();

export type MatchModerationInput = z.input<typeof matchModerationSchema>;
export type MatchModeration = z.output<typeof matchModerationSchema>;

export const manualMatchEntrySchema = z
  .object({
    serverSlug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(SAFE_SERVER_SLUG_REGEX, "Invalid server slug"),
    map: z
      .string()
      .trim()
      .toLowerCase()
      .regex(SAFE_MAP_SLUG_REGEX, "Invalid map slug"),
    startedAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }),
    forfeit: z.boolean().default(false),
    forfeitWinnerTeam: z.number().int().min(0).max(1).nullable().default(null),
    p0SteamId: steamId64Schema,
    p0Name: z.string().trim().min(1).max(64),
    p0Score: z.number().int().min(-100).max(9999),
    p0Frags: z.number().int().min(-100).max(9999),
    p0Deaths: z.number().int().min(0).max(9999),
    p1SteamId: steamId64Schema,
    p1Name: z.string().trim().min(1).max(64),
    p1Score: z.number().int().min(-100).max(9999),
    p1Frags: z.number().int().min(-100).max(9999),
    p1Deaths: z.number().int().min(0).max(9999),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.p0SteamId === data.p1SteamId) {
      ctx.addIssue({
        code: "custom",
        path: ["p1SteamId"],
        message: "Player 1 and Player 2 SteamID64 must be different",
      });
    }
    const startMs = Date.parse(data.startedAt);
    const endMs = Date.parse(data.endedAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      ctx.addIssue({
        code: "custom",
        path: ["endedAt"],
        message: "endedAt must be strictly after startedAt",
      });
    } else if (endMs - startMs > MAX_MATCH_WALL_CLOCK_SECONDS * 1000) {
      ctx.addIssue({
        code: "custom",
        path: ["endedAt"],
        message: `endedAt - startedAt must be at most ${MAX_MATCH_WALL_CLOCK_SECONDS} seconds`,
      });
    }
    if (data.forfeit && data.forfeitWinnerTeam === null) {
      ctx.addIssue({
        code: "custom",
        path: ["forfeitWinnerTeam"],
        message: "forfeitWinnerTeam is required when forfeit is true",
      });
    }
  });

export type ManualMatchEntryInput = z.input<typeof manualMatchEntrySchema>;
export type ManualMatchEntry = z.output<typeof manualMatchEntrySchema>;

function generateRandomHex(byteCount = 4): string {
  const maybeCrypto = (
    globalThis as {
      crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array };
    }
  ).crypto;
  if (maybeCrypto?.getRandomValues) {
    const bytes = new Uint8Array(byteCount);
    maybeCrypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  let out = "";
  for (let i = 0; i < byteCount; i++) {
    out += Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0");
  }
  return out;
}

/**
 * Synthesizes a strict schema-v1 `MatchLog` payload (`gametypeVariant: "admin_manual"`)
 * from validated structured admin input.
 */
export function synthesizeManualMatchLog(
  rawInput: ManualMatchEntryInput,
  randomSuffix?: string,
): MatchLog {
  const input = manualMatchEntrySchema.parse(rawInput);
  const startMs = Date.parse(input.startedAt);
  const endMs = Date.parse(input.endedAt);
  const durationSeconds = Math.max(1, Math.round((endMs - startMs) / 1000));
  const epochSec = Math.floor(endMs / 1000);
  const suffix = (randomSuffix ?? generateRandomHex(4)).replace(
    /[^a-zA-Z0-9]/g,
    "",
  );
  const matchUuid = `manual_${epochSec}_${input.map}_${suffix || "0000"}`;

  const emptyItems = {
    megaHealth: 0,
    redArmor: 0,
    yellowArmor: 0,
    greenArmor: 0,
    armorShards: 0,
  };

  return matchLogSchema.parse({
    schemaVersion: 1,
    matchUuid,
    serverSlug: input.serverSlug,
    gametype: "duel",
    gametypeVariant: "admin_manual",
    map: input.map,
    startedAt: new Date(startMs).toISOString(),
    endedAt: new Date(endMs).toISOString(),
    durationSeconds,
    timeLimitSeconds: REQUIRED_RANKED_DUEL_TIMELIMIT_SECONDS,
    overtimeSeconds: Math.max(0, durationSeconds - REQUIRED_RANKED_DUEL_TIMELIMIT_SECONDS),
    forfeit: input.forfeit,
    forfeitWinnerTeam: input.forfeit ? input.forfeitWinnerTeam : null,
    demoFilename: null,
    clips: [],
    teams: [
      {
        teamIndex: 0,
        score: input.p0Score,
        players: [
          {
            steamId: input.p0SteamId,
            clientNum: 0,
            rawName: input.p0Name,
            isBot: false,
            score: input.p0Score,
            frags: input.p0Frags,
            deaths: input.p0Deaths,
            suicides: 0,
            damageGiven: 0,
            damageTaken: 0,
            healthTaken: 0,
            armorTaken: 0,
            items: emptyItems,
            weapons: {},
          },
        ],
      },
      {
        teamIndex: 1,
        score: input.p1Score,
        players: [
          {
            steamId: input.p1SteamId,
            clientNum: 1,
            rawName: input.p1Name,
            isBot: false,
            score: input.p1Score,
            frags: input.p1Frags,
            deaths: input.p1Deaths,
            suicides: 0,
            damageGiven: 0,
            damageTaken: 0,
            healthTaken: 0,
            armorTaken: 0,
            items: emptyItems,
            weapons: {},
          },
        ],
      },
    ],
  });
}

export const rconCommandSchema = z.discriminatedUnion("command", [
  z.object({ command: z.literal("status") }).strict(),
  z
    .object({
      command: z.literal("map"),
      mapSlug: z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          SAFE_MAP_SLUG_REGEX,
          "Map slug must contain only lowercase letters, numbers, '_' or '-'",
        ),
    })
    .strict(),
  z.object({ command: z.literal("match_restart") }).strict(),
  z
    .object({
      command: z.literal("kick"),
      clientId: z
        .number()
        .int("Client slot ID must be an integer")
        .min(0, "Client slot ID must be >= 0")
        .max(255, "Client slot ID must be <= 255"),
    })
    .strict(),
  z
    .object({
      command: z.literal("say"),
      message: z
        .string()
        .trim()
        .min(1, "Message cannot be empty")
        .max(180, "Message must be at most 180 characters")
        .refine(
          (val) => !hasControlOrInjectionChars(val),
          "Message contains disallowed control or command-delimiter characters",
        ),
    })
    .strict(),
  z
    .object({
      command: z.literal("competition_mappool"),
      poolSlug: z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          COMPETITION_POOL_SLUG_REGEX,
          "Pool slug must be 1-48 lowercase alphanumeric, '_' or '-' characters starting with a-z or 0-9",
        ),
    })
    .strict(),
  z
    .object({
      command: z.literal("competition_assign_refresh"),
      cupMatchId: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      command: z.literal("competition_dm_start"),
      mapSlug: z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          SAFE_MAP_SLUG_REGEX,
          "Map slug must contain only lowercase letters, numbers, '_' or '-'",
        ),
      timeLimitMin: z
        .number()
        .int()
        .min(CUP_CEREMONIAL_DM_MIN_TIME_LIMIT)
        .max(CUP_CEREMONIAL_DM_MAX_TIME_LIMIT),
    })
    .strict(),
  z
    .object({
      command: z.literal("competition_dm_timelimit"),
      timeLimitMin: z
        .number()
        .int()
        .min(CUP_CEREMONIAL_DM_MIN_TIME_LIMIT)
        .max(CUP_CEREMONIAL_DM_MAX_TIME_LIMIT),
    })
    .strict(),
  z
    .object({
      command: z.literal("competition_dm_return"),
      gametype: z.enum(["duel_ranked"]).default("duel_ranked"),
    })
    .strict(),
  z
    .object({
      command: z.literal("competition_dm_gametype"),
      gametype: z.enum(["dm_ranked", "duel_ranked"]).default("dm_ranked"),
    })
    .strict(),
  z.object({ command: z.literal("fs_restart") }).strict(),
  z.object({ command: z.literal("quit") }).strict(),
  z.object({ command: z.literal("ssh_restart") }).strict(),
]);

export type RconCommandInput = z.infer<typeof rconCommandSchema>;

export const BAN_DURATION_PRESETS = [
  "permanent",
  "24h",
  "3d",
  "7d",
  "30d",
  "custom",
] as const;
export type BanDurationPreset = (typeof BAN_DURATION_PRESETS)[number];

export const MODERATION_EVENT_TYPES = [
  "slur_name_kick",
  "slur_chat_kick",
  "ban_kick",
] as const;
export type ModerationEventType = (typeof MODERATION_EVENT_TYPES)[number];

export const MODERATION_EVENT_CHANNELS = [
  "name",
  "say",
  "say_team",
  "connect",
] as const;
export type ModerationEventChannel = (typeof MODERATION_EVENT_CHANNELS)[number];

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

const optionalDisplayNameOverrideSchema = z
  .string()
  .trim()
  .max(32, "Custom replacement name must be at most 32 characters")
  .refine(
    (v) => !hasControlChars(v),
    "Custom replacement name contains disallowed control characters",
  )
  .nullable()
  .optional()
  .transform((v) => (!v || v.length === 0 ? null : v));

const optionalModerationNoteSchema = z
  .string()
  .trim()
  .max(500, "Text must be at most 500 characters")
  .nullable()
  .optional()
  .transform((v) => (!v || v.length === 0 ? null : v));

const optionalIsoDatetimeSchema = z
  .string()
  .trim()
  .nullable()
  .optional()
  .transform((v) => (!v || v.length === 0 ? null : v))
  .refine(
    (v) => v === null || z.string().datetime({ offset: true }).safeParse(v).success,
    "expiresAt must be a valid ISO-8601 datetime with timezone offset",
  );

export const playerBanCreateSchema = z
  .object({
    steamId: steamId64Schema,
    durationPreset: z.enum(BAN_DURATION_PRESETS).default("permanent"),
    expiresAt: optionalIsoDatetimeSchema,
    hideProfile: z.boolean().default(false),
    obscureName: z.boolean().default(false),
    displayNameOverride: optionalDisplayNameOverrideSchema,
    reason: optionalModerationNoteSchema,
    adminNote: optionalModerationNoteSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.durationPreset === "custom" && data.expiresAt === null) {
      ctx.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message: "expiresAt is required when durationPreset is custom",
      });
    }
  });

export type PlayerBanCreateInput = z.input<typeof playerBanCreateSchema>;
export type PlayerBanCreate = z.output<typeof playerBanCreateSchema>;

export const playerBanUpdateSchema = z
  .object({
    banId: z.number().int().positive(),
    expiresAt: optionalIsoDatetimeSchema,
    hideProfile: z.boolean().default(false),
    reason: optionalModerationNoteSchema,
    adminNote: optionalModerationNoteSchema,
  })
  .strict();

export type PlayerBanUpdateInput = z.input<typeof playerBanUpdateSchema>;
export type PlayerBanUpdate = z.output<typeof playerBanUpdateSchema>;

export const playerBanRevokeSchema = z
  .object({
    banId: z.number().int().positive(),
    revokeReason: optionalModerationNoteSchema,
  })
  .strict();

export type PlayerBanRevokeInput = z.input<typeof playerBanRevokeSchema>;
export type PlayerBanRevoke = z.output<typeof playerBanRevokeSchema>;

export const playerModerationUpsertSchema = z
  .object({
    steamId: steamId64Schema,
    obscureName: z.boolean().default(false),
    displayNameOverride: optionalDisplayNameOverrideSchema,
    note: optionalModerationNoteSchema,
  })
  .strict();

export type PlayerModerationUpsertInput = z.input<
  typeof playerModerationUpsertSchema
>;
export type PlayerModerationUpsert = z.output<
  typeof playerModerationUpsertSchema
>;

export const slurRuleUpsertSchema = z
  .object({
    id: z.number().int().positive().optional(),
    term: z
      .string()
      .trim()
      .min(2, "Term must be at least 2 characters")
      .max(80, "Term must be at most 80 characters")
      .refine(
        (v) => !hasControlChars(v),
        "Term contains disallowed control characters",
      ),
    category: z.enum(SLUR_CATEGORIES).default("custom"),
    matchMode: z.enum(SLUR_MATCH_MODES).default("substring"),
    isActive: z.boolean().default(true),
  })
  .strict();

export type SlurRuleUpsertInput = z.input<typeof slurRuleUpsertSchema>;
export type SlurRuleUpsert = z.output<typeof slurRuleUpsertSchema>;

export const slurAllowlistUpsertSchema = z
  .object({
    term: z
      .string()
      .trim()
      .min(2, "Allowlist term must be at least 2 characters")
      .max(80, "Allowlist term must be at most 80 characters")
      .refine(
        (v) => !hasControlChars(v),
        "Allowlist term contains disallowed control characters",
      ),
    note: z
      .string()
      .trim()
      .max(300, "Note must be at most 300 characters")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
  })
  .strict();

export type SlurAllowlistUpsertInput = z.input<
  typeof slurAllowlistUpsertSchema
>;
export type SlurAllowlistUpsert = z.output<typeof slurAllowlistUpsertSchema>;

export const internalModerationEventSchema = z
  .object({
    eventType: z.enum(MODERATION_EVENT_TYPES),
    steamId: z
      .string()
      .trim()
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v))
      .refine(
        (v) => v === null || steamId64Schema.safeParse(v).success,
        "Invalid SteamID64",
      ),
    playerNameRaw: z.string().min(1).max(128),
    playerNameClean: z.string().min(1).max(128),
    channel: z.enum(MODERATION_EVENT_CHANNELS),
    offendingText: z
      .string()
      .max(512)
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
    matchedRuleId: z.number().int().positive().nullable().optional().default(null),
    matchedTerm: z
      .string()
      .max(80)
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
    occurredAt: z.union([
      z.string().datetime({ offset: true }),
      z.number().int().positive(),
    ]),
  })
  .strict();

export type InternalModerationEvent = z.output<
  typeof internalModerationEventSchema
>;

export const internalModerationEventsBatchSchema = z
  .object({
    events: z.array(internalModerationEventSchema).min(1).max(50),
  })
  .strict();

export type InternalModerationEventsBatch = z.output<
  typeof internalModerationEventsBatchSchema
>;

export const playerAccountMergeSchema = z
  .object({
    primarySteamId: steamId64Schema,
    altSteamId: steamId64Schema,
    reason: z
      .string()
      .trim()
      .max(500, "Reason must be at most 500 characters")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
    banAlt: z.boolean().default(false),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.primarySteamId === data.altSteamId) {
      ctx.addIssue({
        code: "custom",
        path: ["altSteamId"],
        message: "Primary and alt SteamID64 must be different",
      });
    }
  });

export type PlayerAccountMergeInput = z.input<typeof playerAccountMergeSchema>;
export type PlayerAccountMerge = z.output<typeof playerAccountMergeSchema>;

export const playerAccountUnlinkSchema = z
  .object({
    altSteamId: steamId64Schema,
  })
  .strict();

export type PlayerAccountUnlinkInput = z.input<
  typeof playerAccountUnlinkSchema
>;
export type PlayerAccountUnlink = z.output<typeof playerAccountUnlinkSchema>;
