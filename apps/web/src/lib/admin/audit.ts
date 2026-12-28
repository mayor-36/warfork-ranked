import { adminAuditLogs, type Database } from "@warfork-ranked/db";
import type { AdminRole } from "@warfork-ranked/shared";

const SENSITIVE_KEY_REGEX =
  /password|secret|token|cookie|authorization|private_?key|enc_?key|access_?key|api_?key|csrf/i;

export function sanitizeAuditPayload(
  value: unknown,
  depth = 0,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return sanitizeObject(value as Record<string, unknown>, depth);
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 6) {
    return "[TRUNCATED]";
  }
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    return sanitizeObject(value as Record<string, unknown>, depth + 1);
  }
  return String(value);
}

function sanitizeObject(
  obj: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEY_REGEX.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = sanitizeValue(v, depth);
    }
  }
  return out;
}

export const AUDIT_TARGET_TYPES = [
  "auth",
  "map",
  "match",
  "match_flag",
  "server",
  "rating",
  "xp",
  "job",
  "admin_user",
  "player",
  "slur_rule",
  "slur_allowlist",
  "clip",
  "clip_permission",
  "clip_render_job",
  "clip_render_preset",
  "clip_hud_asset",
  "pickup_mappool",
  "pickup_match",
  "competition",
  "competition_host_permission",
  "cup_vod",
] as const;

export type AuditTargetType = (typeof AUDIT_TARGET_TYPES)[number];

export async function writeAuditLog(
  db: Pick<Database, "insert">,
  entry: {
    actorSteamId: string;
    actorRole: AdminRole | "denied";
    action: string;
    targetType: AuditTargetType;
    targetId: string;
    payload?: Record<string, unknown>;
    ipAddress?: string | null;
  },
): Promise<void> {
  await db.insert(adminAuditLogs).values({
    actorSteamId: entry.actorSteamId,
    actorRole: entry.actorRole,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    payloadJson: sanitizeAuditPayload(entry.payload ?? {}),
    ipAddress: entry.ipAddress ?? null,
  });
}
