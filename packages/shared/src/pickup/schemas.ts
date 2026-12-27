import { z } from "zod";
import { normalizeRegionSlug, REGIONS, type RegionSlug } from "../warfork/regions.js";

export const SUPPORTED_PICKUP_GAMETYPES = [
  "duel",
  "unranked-duel",
  "unranked-bomb",
] as const;

export type PickupGametype = (typeof SUPPORTED_PICKUP_GAMETYPES)[number];

export const UNRANKED_PICKUP_GAMETYPES = [
  "unranked-duel",
  "unranked-bomb",
] as const;

export type UnrankedPickupGametype = (typeof UNRANKED_PICKUP_GAMETYPES)[number];

export const UNRANKED_ANY_REGION = "any" as const;

const SUPPORTED_PICKUP_GAMETYPE_SET: ReadonlySet<string> = new Set(
  SUPPORTED_PICKUP_GAMETYPES,
);

const UNRANKED_PICKUP_GAMETYPE_SET: ReadonlySet<string> = new Set(
  UNRANKED_PICKUP_GAMETYPES,
);

export function isSupportedPickupGametype(
  gametype: string,
): gametype is PickupGametype {
  return SUPPORTED_PICKUP_GAMETYPE_SET.has(gametype);
}

export function isUnrankedGametype(
  gametype: string,
): gametype is UnrankedPickupGametype {
  return UNRANKED_PICKUP_GAMETYPE_SET.has(gametype);
}

export interface PickupQueueConfig {
  gametype: PickupGametype;
  requiredPlayers: number;
  teamCount: number;
  playersPerTeam: number;
  isRanked: boolean;
  requiresSteamLink: boolean;
  isRegionAgnostic: boolean;
  tracksMatches: boolean;
  supportsMappools: boolean;
}

const PICKUP_QUEUE_CONFIGS: Readonly<Record<PickupGametype, PickupQueueConfig>> =
  {
    duel: {
      gametype: "duel",
      requiredPlayers: 2,
      teamCount: 2,
      playersPerTeam: 1,
      isRanked: true,
      requiresSteamLink: true,
      isRegionAgnostic: false,
      tracksMatches: true,
      supportsMappools: true,
    },
    "unranked-duel": {
      gametype: "unranked-duel",
      requiredPlayers: 2,
      teamCount: 2,
      playersPerTeam: 1,
      isRanked: false,
      requiresSteamLink: false,
      isRegionAgnostic: true,
      tracksMatches: false,
      supportsMappools: false,
    },
    "unranked-bomb": {
      gametype: "unranked-bomb",
      requiredPlayers: 6,
      teamCount: 2,
      playersPerTeam: 3,
      isRanked: false,
      requiresSteamLink: false,
      isRegionAgnostic: true,
      tracksMatches: false,
      supportsMappools: false,
    },
  };

export function getPickupQueueConfig(
  gametype: PickupGametype,
): PickupQueueConfig {
  return PICKUP_QUEUE_CONFIGS[gametype];
}

export const KNOWN_UNSUPPORTED_GAMETYPES = [
  "tdm",
  "ca",
  "ctf",
  "ffa",
  "race",
] as const;

export const KNOWN_GAMETYPE_SLUGS = [
  "duel",
  "bomb",
  "unranked",
  "unranked-duel",
  "unranked-bomb",
  "uduel",
  "ubomb",
  "ranked",
  "ranked-duel",
  "rduel",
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

const DOTTED_IPV4_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Pure strict public IPv4 address validator (runtime-agnostic).
 * Rejects hostnames, IPv6, leading-zero octets, RFC1918, loopback, link-local,
 * CGNAT, multicast, reserved/broadcast, and unspecified ranges.
 */
export function isPublicIpv4Address(rawHost: string): boolean {
  const host = rawHost.trim();
  const match = DOTTED_IPV4_REGEX.exec(host);
  if (!match) {
    return false;
  }

  const octets: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const part = match[i]!;
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255 || String(n) !== part) {
      return false;
    }
    octets.push(n);
  }

  const [a, b, c] = octets as [number, number, number, number];
  // 0.0.0.0/8 (unspecified)
  if (a === 0) return false;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return false;
  // 100.64.0.0/10 (CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return false;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return false;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return false;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return false;
  // 192.0.0.0/24 (IETF Protocol Assignments)
  if (a === 192 && b === 0 && c === 0) return false;
  // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && c === 2) return false;
  // 192.88.99.0/24 (6to4 Relay Anycast)
  if (a === 192 && b === 88 && c === 99) return false;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return false;
  // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return false;
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return false;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return false;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return false;

  return true;
}

const DISALLOWED_PASSWORD_CHARS = new Set([
  ";",
  '"',
  "'",
  "`",
  "$",
  "\\",
  "/",
  "?",
  "#",
  "<",
  ">",
  "%",
]);

/**
 * Validates a community server join password: 1..64 printable ASCII characters
 * with no whitespace and no Qfusion/URL control delimiters.
 */
export function isSafeCommunityServerPassword(password: string): boolean {
  if (password.length < 1 || password.length > 64) {
    return false;
  }
  for (let i = 0; i < password.length; i++) {
    const code = password.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) {
      return false;
    }
    if (DISALLOWED_PASSWORD_CHARS.has(password[i]!)) {
      return false;
    }
  }
  return true;
}

export const pickupCommunityServerUpsertSchema = z
  .object({
    gametype: z.enum(UNRANKED_PICKUP_GAMETYPES),
    host: z
      .string()
      .trim()
      .refine(
        isPublicIpv4Address,
        "Host must be a valid public IPv4 address (private, loopback, link-local, multicast, and hostnames are not allowed)",
      ),
    udpPort: z
      .number()
      .int()
      .min(1024, "UDP port must be between 1024 and 65535")
      .max(65535, "UDP port must be between 1024 and 65535"),
    locationLabel: z
      .string()
      .trim()
      .min(1, "Location label is required")
      .max(32, "Location label must be at most 32 characters")
      .refine(
        (val) => !hasControlChars(val),
        "Location label contains disallowed control characters",
      ),
    password: z
      .string()
      .trim()
      .min(1, "Password cannot be empty")
      .max(64, "Password must be at most 64 characters")
      .refine(
        isSafeCommunityServerPassword,
        'Password must be printable ASCII without spaces or ; " \' ` $ \\ / ? # < > % characters',
      )
      .nullable()
      .default(null),
    sortOrder: z
      .number()
      .int()
      .min(0, "Sort order must be between 0 and 999")
      .max(999, "Sort order must be between 0 and 999")
      .default(0),
    isActive: z.boolean().default(true),
  })
  .strict();

export type PickupCommunityServerUpsertInput = z.input<
  typeof pickupCommunityServerUpsertSchema
>;
export type PickupCommunityServerUpsert = z.output<
  typeof pickupCommunityServerUpsertSchema
>;

export const botInternalCommunityProbeSchema = z
  .object({
    gametype: z.enum(UNRANKED_PICKUP_GAMETYPES),
  })
  .strict();

export type BotInternalCommunityProbeInput = z.input<
  typeof botInternalCommunityProbeSchema
>;
export type BotInternalCommunityProbe = z.output<
  typeof botInternalCommunityProbeSchema
>;
