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

export interface AuditDateRangeResult {
  fromDate: Date | null;
  toExclusiveDate: Date | null;
  fromError: string | null;
  toError: string | null;
}

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseStrictUtcDateOnly(raw: string): Date | null {
  const match = DATE_ONLY_REGEX.exec(raw);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return d;
}

export function parseAuditDateRange(
  fromRaw: string | null | undefined,
  toRaw: string | null | undefined,
): AuditDateRangeResult {
  const fromTrimmed = (fromRaw ?? "").trim();
  const toTrimmed = (toRaw ?? "").trim();

  let fromDate: Date | null = null;
  let toExclusiveDate: Date | null = null;
  let fromError: string | null = null;
  let toError: string | null = null;

  if (fromTrimmed) {
    if (DATE_ONLY_REGEX.test(fromTrimmed)) {
      const parsed = parseStrictUtcDateOnly(fromTrimmed);
      if (parsed) {
        fromDate = parsed;
      } else {
        fromError = `Invalid "From" date "${fromTrimmed}". Expected YYYY-MM-DD.`;
      }
    } else {
      const parsed = new Date(fromTrimmed);
      if (!Number.isNaN(parsed.getTime())) {
        fromDate = parsed;
      } else {
        fromError = `Invalid "From" date "${fromTrimmed}". Expected YYYY-MM-DD.`;
      }
    }
  }

  if (toTrimmed) {
    if (DATE_ONLY_REGEX.test(toTrimmed)) {
      const parsed = parseStrictUtcDateOnly(toTrimmed);
      if (parsed) {
        toExclusiveDate = new Date(parsed.getTime() + 24 * 60 * 60 * 1000);
      } else {
        toError = `Invalid "To" date "${toTrimmed}". Expected YYYY-MM-DD.`;
      }
    } else {
      const parsed = new Date(toTrimmed);
      if (!Number.isNaN(parsed.getTime())) {
        toExclusiveDate = new Date(parsed.getTime() + 1);
      } else {
        toError = `Invalid "To" date "${toTrimmed}". Expected YYYY-MM-DD.`;
      }
    }
  }

  if (fromDate && toExclusiveDate && fromDate.getTime() >= toExclusiveDate.getTime()) {
    toError = `"To" date must be on or after "From" date.`;
    fromDate = null;
    toExclusiveDate = null;
  }

  return { fromDate, toExclusiveDate, fromError, toError };
}

const CSV_FORMULA_PREFIX_REGEX = /^[=+\-@\t\r]/;

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  const raw =
    value instanceof Date
      ? value.toISOString()
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);

  const safe = CSV_FORMULA_PREFIX_REGEX.test(raw) ? `'${raw}` : raw;
  if (/[,"\n\r]/.test(safe) || safe !== raw) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export interface AuditCsvRow {
  id: number;
  createdAt: Date | string;
  actorSteamId: string;
  actorRole: string;
  actorName?: string | null;
  action: string;
  targetType: string;
  targetId: string;
  payloadJson: Record<string, unknown>;
  ipAddress: string | null;
}

export function buildAuditCsv(rows: readonly AuditCsvRow[]): string {
  const header = [
    "id",
    "created_at_utc",
    "actor_steam_id",
    "actor_name",
    "actor_role",
    "action",
    "target_type",
    "target_id",
    "payload_json",
    "ip_address",
  ].join(",");

  const lines = rows.map((row) =>
    [
      escapeCsvCell(row.id),
      escapeCsvCell(row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt),
      escapeCsvCell(row.actorSteamId),
      escapeCsvCell(row.actorName ?? ""),
      escapeCsvCell(row.actorRole),
      escapeCsvCell(row.action),
      escapeCsvCell(row.targetType),
      escapeCsvCell(row.targetId),
      escapeCsvCell(row.payloadJson ?? {}),
      escapeCsvCell(row.ipAddress ?? ""),
    ].join(","),
  );

  return [header, ...lines].join("\r\n");
}
