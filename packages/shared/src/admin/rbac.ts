import { isValidSteamId64 } from "../schemas/matchLog.js";

export const ADMIN_ROLES = ["moderator", "operator", "owner"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const ADMIN_PERMISSIONS = [
  "admin:read",
  "matches:moderate",
  "players:moderate",
  "competitions:manage",
  "clips:manage",
  "clips:assets",
  "ratings:recalculate",
  "maps:write",
  "matches:import",
  "moderation:slurs",
  "servers:test",
  "servers:rcon_basic",
  "servers:manage",
  "servers:deploy",
  "servers:rcon_restart",
  "admin:users",
  "admin:audit_read",
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

const MODERATOR_PERMISSIONS: readonly AdminPermission[] = [
  "admin:read",
  "matches:moderate",
  "players:moderate",
  "competitions:manage",
  "clips:manage",
  "ratings:recalculate",
];

const OPERATOR_PERMISSIONS: readonly AdminPermission[] = [
  ...MODERATOR_PERMISSIONS,
  "clips:assets",
  "maps:write",
  "matches:import",
  "moderation:slurs",
  "servers:test",
  "servers:rcon_basic",
];

const OWNER_PERMISSIONS: readonly AdminPermission[] = [...ADMIN_PERMISSIONS];

export const ROLE_PERMISSIONS: Readonly<
  Record<AdminRole, readonly AdminPermission[]>
> = {
  moderator: MODERATOR_PERMISSIONS,
  operator: OPERATOR_PERMISSIONS,
  owner: OWNER_PERMISSIONS,
};

const ROLE_PERMISSION_SETS: Readonly<
  Record<AdminRole, ReadonlySet<AdminPermission>>
> = {
  moderator: new Set(MODERATOR_PERMISSIONS),
  operator: new Set(OPERATOR_PERMISSIONS),
  owner: new Set(OWNER_PERMISSIONS),
};

const ADMIN_ROLE_SET: ReadonlySet<string> = new Set(ADMIN_ROLES);

export function isAdminRole(value: string | null | undefined): value is AdminRole {
  return typeof value === "string" && ADMIN_ROLE_SET.has(value);
}

/**
 * Parses `ADMIN_OWNER_STEAM_IDS` (comma/whitespace-separated SteamID64s).
 */
export function parseOwnerSteamIds(raw: string | undefined): Set<string> {
  const result = new Set<string>();
  if (!raw) {
    return result;
  }
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (isValidSteamId64(trimmed)) {
      result.add(trimmed);
    }
  }
  return result;
}

export interface DbAdminUserRecord {
  role: string;
  isActive: boolean;
}

/**
 * Resolves the effective RBAC role for a SteamID64.
 * `ownerSteamIds` is authoritative for lockout protection and always resolves to `"owner"`.
 */
export function resolveEffectiveRole(
  steamId: string,
  dbUser: DbAdminUserRecord | null | undefined,
  ownerSteamIds: ReadonlySet<string>,
): AdminRole | null {
  if (!isValidSteamId64(steamId)) {
    return null;
  }
  if (ownerSteamIds.has(steamId)) {
    return "owner";
  }
  if (dbUser && dbUser.isActive && isAdminRole(dbUser.role)) {
    return dbUser.role;
  }
  return null;
}

export function getPermissionsForRole(
  role: AdminRole | null | undefined,
): readonly AdminPermission[] {
  if (!role || !isAdminRole(role)) {
    return [];
  }
  return ROLE_PERMISSIONS[role];
}

export function hasPermission(
  role: AdminRole | null | undefined,
  permission: AdminPermission,
): boolean {
  if (!role || !isAdminRole(role)) {
    return false;
  }
  return ROLE_PERMISSION_SETS[role].has(permission);
}

export const ADMIN_JOB_TYPES = [
  "asset.upload_map",
  "asset.sync_maps_r2",
  "asset.upload_hud",
  "rating.recalculate",
  "xp.recalculate",
  "player.merge",
  "match.ingest_manual",
  "server.test",
  "server.deploy",
  "server.rcon",
  "server.rcon_secret",
] as const;

export type AdminJobType = (typeof ADMIN_JOB_TYPES)[number];

const RCON_BASIC_COMMANDS = new Set([
  "status",
  "map",
  "match_restart",
  "kick",
  "say",
  "fs_restart",
  "competition_mappool",
]);

const RCON_RESTART_COMMANDS = new Set(["quit", "ssh_restart"]);

/**
 * Returns the RBAC permission required to execute a queued `admin_jobs` row.
 * Used by both `apps/web` at enqueue time and `apps/worker` before job execution.
 */
export function getRequiredPermissionForJob(
  type: string,
  paramsJson?: Readonly<Record<string, unknown>>,
): AdminPermission | null {
  switch (type) {
    case "asset.upload_map":
    case "asset.sync_maps_r2":
      return "maps:write";
    case "asset.upload_hud":
      return "clips:assets";
    case "rating.recalculate":
    case "xp.recalculate":
      return "ratings:recalculate";
    case "player.merge":
      return "players:moderate";
    case "match.ingest_manual":
      return "matches:import";
    case "server.test":
      return "servers:test";
    case "server.deploy":
      return "servers:deploy";
    case "server.rcon_secret":
      return "servers:manage";
    case "server.rcon": {
      const command =
        typeof paramsJson?.command === "string"
          ? paramsJson.command.trim().toLowerCase()
          : "";
      if (RCON_RESTART_COMMANDS.has(command)) {
        return "servers:rcon_restart";
      }
      if (RCON_BASIC_COMMANDS.has(command)) {
        return "servers:rcon_basic";
      }
      return null;
    }
    default:
      return null;
  }
}
