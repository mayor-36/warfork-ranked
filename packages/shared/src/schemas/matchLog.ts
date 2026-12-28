import { z } from "zod";

export const MIN_STEAM_ID_64 = 76_561_197_960_265_729n;
export const MAX_STEAM_ID_64 = 76_561_202_255_233_023n;
export const STEAM_ID_64_DIGITS_REGEX = /^\d{17}$/;
export const STEAM_ID_64_REGEX = /^76561(?:19[789]\d{9}|20[012]\d{9})$/;
export const MAX_PG_INT = 2_147_483_647;
export const MIN_PG_INT = -2_147_483_648;
export const MAX_DURATION_CLOCK_DRIFT_SECONDS = 60;
export const MAX_MATCH_WALL_CLOCK_SECONDS = 86_400;

/**
 * Validates that a string is a 17-digit individual public SteamID64
 * (`0x0110000100000000 + accountId`, spanning `76561197960265729..76561202255233023`).
 */
export function isValidSteamId64(value: string): boolean {
  if (!STEAM_ID_64_DIGITS_REGEX.test(value)) {
    return false;
  }
  const parsed = BigInt(value);
  return parsed >= MIN_STEAM_ID_64 && parsed <= MAX_STEAM_ID_64;
}

export const steamId64Schema = z
  .string()
  .refine(
    isValidSteamId64,
    "SteamID64 must be a valid 17-digit individual SteamID64 (76561197960265729..76561202255233023)",
  );

export const weaponStatsSchema = z
  .object({
    shots: z.number().int().min(0).max(MAX_PG_INT),
    hits: z.number().int().min(0).max(MAX_PG_INT),
    damage: z.number().int().min(0).max(MAX_PG_INT),
  })
  .strict();

export const playerWeaponsSchema = z
  .object({
    gb: weaponStatsSchema.optional(),
    mg: weaponStatsSchema.optional(),
    rg: weaponStatsSchema.optional(),
    gl: weaponStatsSchema.optional(),
    rl: weaponStatsSchema.optional(),
    pg: weaponStatsSchema.optional(),
    lg: weaponStatsSchema.optional(),
    eb: weaponStatsSchema.optional(),
  })
  .strict();

export const playerItemsSchema = z
  .object({
    megaHealth: z.number().int().min(0).max(MAX_PG_INT).default(0),
    redArmor: z.number().int().min(0).max(MAX_PG_INT).default(0),
    yellowArmor: z.number().int().min(0).max(MAX_PG_INT).default(0),
    greenArmor: z.number().int().min(0).max(MAX_PG_INT).default(0),
    armorShards: z.number().int().min(0).max(MAX_PG_INT).default(0),
  })
  .strict();

export const playerHighlightsSchema = z
  .object({
    midairKills: z.number().int().min(0).max(MAX_PG_INT).default(0),
    gunbladeMeleeKills: z.number().int().min(0).max(MAX_PG_INT).default(0),
    telefrags: z.number().int().min(0).max(MAX_PG_INT).default(0),
    maxDeficit: z.number().int().min(0).max(MAX_PG_INT).default(0),
    buzzerBeater: z.boolean().default(false),
    firstBlood: z.boolean().default(false),
    maxKillstreak: z.number().int().min(0).max(MAX_PG_INT).default(0),
    speedKills: z.number().int().min(0).max(MAX_PG_INT).default(0),
    maxKillSpeed: z.number().int().min(0).max(MAX_PG_INT).default(0),
    lowHpKills: z.number().int().min(0).max(MAX_PG_INT).default(0),
    regulationDamageDiff: z
      .number()
      .int()
      .min(0)
      .max(MAX_PG_INT)
      .nullable()
      .default(null),
  })
  .strict();

export const matchClipSchema = z
  .object({
    timestampSeconds: z.number().nonnegative().max(86_400),
    steamId: steamId64Schema.nullable().optional(),
    clientNum: z.number().int().nonnegative().max(255).optional(),
    targetSteamId: steamId64Schema.nullable().optional(),
    targetClientNum: z.number().int().nonnegative().max(255).optional(),
    killCount: z.number().int().min(1).max(5).optional().default(1),
    label: z.string().max(200).optional(),
  })
  .strict();

export const matchPlayerSchema = z
  .object({
    steamId: steamId64Schema.nullable(),
    clientNum: z.number().int().nonnegative().max(255),
    rawName: z.string().min(1).max(128),
    isBot: z.boolean(),
    score: z.number().int().min(MIN_PG_INT).max(MAX_PG_INT),
    frags: z.number().int().min(MIN_PG_INT).max(MAX_PG_INT),
    deaths: z.number().int().min(0).max(MAX_PG_INT),
    suicides: z.number().int().min(0).max(MAX_PG_INT),
    damageGiven: z.number().int().min(0).max(MAX_PG_INT),
    damageTaken: z.number().int().min(0).max(MAX_PG_INT),
    healthTaken: z.number().int().min(0).max(MAX_PG_INT),
    armorTaken: z.number().int().min(0).max(MAX_PG_INT),
    items: playerItemsSchema,
    weapons: playerWeaponsSchema,
    highlights: playerHighlightsSchema.optional(),
  })
  .strict();

export const matchTeamSchema = z
  .object({
    teamIndex: z.number().int().nonnegative().max(16),
    score: z.number().int().min(MIN_PG_INT).max(MAX_PG_INT),
    players: z.array(matchPlayerSchema).max(32),
  })
  .strict();

export const SAFE_FILENAME_REGEX = /^[A-Za-z0-9._-]+$/;

export const matchLogSchema = z
  .object({
    schemaVersion: z.literal(1),
    matchUuid: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_.-]+$/, "matchUuid contains unsafe characters"),
    serverSlug: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/i, "serverSlug contains unsafe characters"),
    gametype: z
      .string()
      .min(1)
      .max(32)
      .refine(
        // eslint-disable-next-line no-control-regex
        (val) => !/[\x00-\x1f\x7f]/.test(val),
        "gametype contains control characters",
      ),
    gametypeVariant: z
      .string()
      .min(1)
      .max(64)
      .refine(
        // eslint-disable-next-line no-control-regex
        (val) => !/[\x00-\x1f\x7f]/.test(val),
        "gametypeVariant contains control characters",
      ),
    map: z
      .string()
      .min(1)
      .max(64)
      .refine(
        // eslint-disable-next-line no-control-regex
        (val) => !/[\x00-\x1f\x7f/\\]/.test(val) && !val.includes(".."),
        "map contains unsafe path or control characters",
      ),
    startedAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }),
    durationSeconds: z.number().int().nonnegative().max(86_400),
    timeLimitSeconds: z.number().int().nonnegative().max(86_400),
    overtimeSeconds: z.number().int().nonnegative().max(86_400),
    forfeit: z.boolean(),
    forfeitWinnerTeam: z.number().int().nonnegative().max(16).nullable(),
    demoFilename: z
      .string()
      .min(1)
      .max(255)
      .refine(
        (val) =>
          // eslint-disable-next-line no-control-regex
          !/[\x00-\x1f\x7f/\\]/.test(val) &&
          !val.includes("..") &&
          !val.startsWith("."),
        "demoFilename must be a safe single filename",
      )
      .nullable(),
    clips: z.array(matchClipSchema).max(100).default([]),
    teams: z.array(matchTeamSchema).min(1).max(8),
  })
  .strict()
  .superRefine((data, ctx) => {
    const startMs = Date.parse(data.startedAt);
    const endMs = Date.parse(data.endedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      if (endMs < startMs) {
        ctx.addIssue({
          code: "custom",
          path: ["endedAt"],
          message: "endedAt must be greater than or equal to startedAt",
        });
      } else {
        const wallClockSeconds = Math.round((endMs - startMs) / 1000);
        if (wallClockSeconds > MAX_MATCH_WALL_CLOCK_SECONDS) {
          ctx.addIssue({
            code: "custom",
            path: ["endedAt"],
            message: `endedAt - startedAt exceeds maximum ${MAX_MATCH_WALL_CLOCK_SECONDS} seconds`,
          });
        } else if (
          data.durationSeconds >
          wallClockSeconds + MAX_DURATION_CLOCK_DRIFT_SECONDS
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["durationSeconds"],
            message: `durationSeconds (${data.durationSeconds}) exceeds wall-clock duration (${wallClockSeconds}s) by more than ${MAX_DURATION_CLOCK_DRIFT_SECONDS}s`,
          });
        }
      }
    }

    const seenTeamIndices = new Set<number>();
    for (const team of data.teams) {
      if (seenTeamIndices.has(team.teamIndex)) {
        ctx.addIssue({
          code: "custom",
          path: ["teams"],
          message: "teams must have distinct teamIndex values",
        });
        break;
      }
      seenTeamIndices.add(team.teamIndex);
    }

    if (data.forfeit && data.forfeitWinnerTeam !== null) {
      if (!seenTeamIndices.has(data.forfeitWinnerTeam)) {
        ctx.addIssue({
          code: "custom",
          path: ["forfeitWinnerTeam"],
          message: "forfeitWinnerTeam must match a teamIndex present in teams",
        });
      }
    } else if (!data.forfeit && data.forfeitWinnerTeam !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["forfeitWinnerTeam"],
        message: "forfeitWinnerTeam must be null when forfeit is false",
      });
    }
  });

export type SteamId64 = z.infer<typeof steamId64Schema>;
export type WeaponStats = z.infer<typeof weaponStatsSchema>;
export type PlayerWeapons = z.infer<typeof playerWeaponsSchema>;
export type PlayerItems = z.infer<typeof playerItemsSchema>;
export type PlayerHighlights = z.infer<typeof playerHighlightsSchema>;
export type MatchClip = z.infer<typeof matchClipSchema>;
export type MatchClipInput = z.input<typeof matchClipSchema>;
export type MatchPlayer = z.infer<typeof matchPlayerSchema>;
export type MatchTeam = z.infer<typeof matchTeamSchema>;
export type MatchLog = z.infer<typeof matchLogSchema>;
export type MatchLogInput = z.input<typeof matchLogSchema>;
