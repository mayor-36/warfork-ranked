import { adminAuditLogs, type Database } from "@warfork-ranked/db";
import type { AdminRole } from "@warfork-ranked/shared";

const SENSITIVE_KEY_REGEX =
  /password|secret|token|cookie|authorization|private_?key|enc_?key|access_?key|api_?key|csrf/i;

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
  for (const [key, val] of Object.entries(obj)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = sanitizeValue(val, depth);
    }
  }
  return out;
}

export type BotAuditTargetType =
  | "pickup_mappool"
  | "pickup_match"
  | "pickup_community_server";

export async function writeBotAuditLog(
  db: Pick<Database, "insert">,
  entry: {
    actorSteamId: string;
    actorRole: AdminRole;
    action: string;
    targetType: BotAuditTargetType;
    targetId: string;
    payload?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(adminAuditLogs).values({
    actorSteamId: entry.actorSteamId,
    actorRole: entry.actorRole,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    payloadJson: sanitizeObject(entry.payload ?? {}, 0),
    ipAddress: null,
  });
}
