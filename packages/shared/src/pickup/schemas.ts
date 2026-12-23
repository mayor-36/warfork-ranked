import { z } from "zod";
import { normalizeRegionSlug, REGIONS, type RegionSlug } from "../warfork/regions.js";

export const KNOWN_UNSUPPORTED_GAMETYPES = [
  "tdm",
  "ca",
  "ctf",
  "ffa",
  "bomb",
  "race",
] as const;

export const KNOWN_GAMETYPE_SLUGS = [
  "duel",
  ...KNOWN_UNSUPPORTED_GAMETYPES,
] as const;

export const RESERVED_MAPPOOL_SLUGS = [
  "all",
  "default",
  "eu",
  "na",
  ...REGIONS,
  ...REGIONS.map((region) => region.replace(/-/g, "_")),
  ...KNOWN_GAMETYPE_SLUGS,
] as const;

export const RESERVED_MAPPOOL_SLUG_SET: ReadonlySet<string> = new Set(
  RESERVED_MAPPOOL_SLUGS,
);

export const PICKUP_MAPPOOL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const SAFE_PICKUP_MAP_SLUG_REGEX = /^[a-z0-9_-]{1,64}$/;
const SAFE_GAMETYPE_REGEX = /^[a-z0-9_-]{1,32}$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

export const pickupMappoolUpsertSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        PICKUP_MAPPOOL_SLUG_REGEX,
        "Mappool slug must be 2-32 lowercase alphanumeric, underscore, or hyphen characters starting with a-z or 0-9",
      )
      .refine(
        (val) =>
          !RESERVED_MAPPOOL_SLUG_SET.has(val) &&
          normalizeRegionSlug(val) === null,
        "Mappool slug cannot be a reserved region, gametype, or system token",
      ),
    displayName: z
      .string()
      .trim()
      .min(1, "Display name is required")
      .max(64, "Display name must be at most 64 characters")
      .refine(
        (val) => !hasControlChars(val),
        "Display name contains disallowed control characters",
      ),
    gametype: z
      .string()
      .trim()
      .toLowerCase()
      .regex(SAFE_GAMETYPE_REGEX, "Invalid gametype slug")
      .default("duel"),
    mapSlugs: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(
            SAFE_PICKUP_MAP_SLUG_REGEX,
            "Map slug must be 1-64 lowercase alphanumeric, underscore, or hyphen characters",
          ),
      )
      .transform((slugs) => {
        const seen = new Set<string>();
        const deduped: string[] = [];
        for (const slug of slugs) {
          if (!seen.has(slug)) {
            seen.add(slug);
            deduped.push(slug);
          }
        }
        return deduped;
      })
      .refine((slugs) => slugs.length >= 1, "At least one map slug is required")
      .refine(
        (slugs) => slugs.length <= 64,
        "At most 64 unique map slugs are allowed",
      ),
    isActive: z.boolean().default(true),
  })
  .strict();

export type PickupMappoolUpsertInput = z.input<typeof pickupMappoolUpsertSchema>;
export type PickupMappoolUpsert = z.output<typeof pickupMappoolUpsertSchema>;

const canonicalRegionFieldSchema = z
  .string()
  .trim()
  .min(1, "Region is required")
  .transform((val, ctx): RegionSlug => {
    const normalized = normalizeRegionSlug(val);
    if (!normalized) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid region "${val}". Valid regions: ${REGIONS.join(", ")}`,
      });
      return z.NEVER;
    }
    return normalized;
  });

const playerNamesTupleSchema = z.tuple([
  z.string().trim().min(1, "Player 1 name is required").max(64),
  z.string().trim().min(1, "Player 2 name is required").max(64),
]);

const mapSlugFieldSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    SAFE_PICKUP_MAP_SLUG_REGEX,
    "Map slug must be 1-64 lowercase alphanumeric, underscore, or hyphen characters",
  );

export const botInternalProvisionSchema = z
  .object({
    pickupId: z.number().int().positive(),
    region: canonicalRegionFieldSchema,
    mapSlug: mapSlugFieldSchema,
    playerNames: playerNamesTupleSchema,
    reservedServerIds: z
      .array(z.number().int().positive())
      .max(100)
      .default([]),
  })
  .strict();

export type BotInternalProvisionInput = z.input<
  typeof botInternalProvisionSchema
>;
export type BotInternalProvision = z.output<typeof botInternalProvisionSchema>;

export const botInternalRerollSchema = z
  .object({
    pickupId: z.number().int().positive(),
    serverId: z.number().int().positive(),
    mapSlug: mapSlugFieldSchema,
    playerNames: playerNamesTupleSchema,
  })
  .strict();

export type BotInternalRerollInput = z.input<typeof botInternalRerollSchema>;
export type BotInternalReroll = z.output<typeof botInternalRerollSchema>;
