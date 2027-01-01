export function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatUtcTimestamp(date: Date | string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) {
    return "—";
  }
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

export function formatUtcDate(date: Date | string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) {
    return "—";
  }
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function formatPercent(
  numerator: number,
  denominator: number,
  decimals = 1,
): string {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return "—";
  }
  return `${((numerator / denominator) * 100).toFixed(decimals)}%`;
}

export function formatDelta(delta: number): string {
  if (delta > 0) {
    return `+${delta}`;
  }
  return `${delta}`;
}

export function formatLeaderboardRank(rank: number | null): string {
  return rank === null ? "—" : `#${rank}`;
}

export function formatAchievementDetail(detail: string | null | undefined): string {
  if (!detail) {
    return "";
  }
  return detail.replace(/(-?\d+)--(\d+)/g, "$1 : -$2");
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "—";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes < 1024 * 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${(bytes / (1024 * 1024 * 1024 * 1024)).toFixed(2)} TB`;
}

export function formatUnrankedReason(reason: string | null): string {
  switch (reason) {
    case "too_short":
      return "Too short";
    case "bot_present":
      return "Bot match";
    case "missing_steam_id":
      return "Unverified SteamID";
    case "duplicate_steam_id":
      return "Duplicate SteamID";
    case "invalid_team_size":
      return "Non-1v1";
    case "invalid_team_index":
      return "Invalid teams";
    case "invalid_forfeit":
      return "Invalid forfeit";
    case "unsupported_gametype":
      return "Unranked gametype";
    case "non_standard_timelimit":
      return "Non-10-min timelimit";
    case "admin_voided":
      return "Voided by admin";
    default:
      return reason ?? "Unranked";
  }
}

export const MIN_SEARCH_QUERY_LENGTH = 2;
export const MAX_SEARCH_QUERY_LENGTH = 64;
export const MAX_API_OFFSET = 10_000;
export const MAX_PAGE = 200;
export const ALLOWED_GAMETYPES = ["duel"] as const;

export function isAllowedGametype(value: string): boolean {
  return (ALLOWED_GAMETYPES as readonly string[]).includes(value);
}

export function sanitizeSearchQuery(
  raw: string | null | undefined,
  maxLen = MAX_SEARCH_QUERY_LENGTH,
): string {
  if (!raw) {
    return "";
  }
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 32 && code !== 127) {
      cleaned += raw[i];
    }
  }
  return cleaned.trim().slice(0, maxLen);
}

export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function parseIntParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

export function parseBooleanParam(
  raw: string | null,
  fallback = false,
): boolean {
  if (raw === null) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }
  return fallback;
}
