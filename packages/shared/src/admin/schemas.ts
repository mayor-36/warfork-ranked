import { z } from "zod";
import {
  matchLogSchema,
  steamId64Schema,
  type MatchLog,
} from "../schemas/matchLog.js";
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
      .transform((v) => (!v || v.length === 0 ? null : v)),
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
    timeLimitSeconds: Math.min(86_400, Math.max(600, durationSeconds)),
    overtimeSeconds: Math.max(0, durationSeconds - 600),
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
  z.object({ command: z.literal("fs_restart") }).strict(),
  z.object({ command: z.literal("quit") }).strict(),
  z.object({ command: z.literal("ssh_restart") }).strict(),
]);

export type RconCommandInput = z.infer<typeof rconCommandSchema>;
