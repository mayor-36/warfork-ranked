import { stripWarforkColors } from "../warfork/colors.js";

const DISCORD_MARKDOWN_REGEX = /[\\*_~`|>]/g;
const RCON_ANNOUNCEMENT_MAX_NAME_LENGTH = 24;

/**
 * Formats a player's regional rating badge for Discord embeds and queue panels.
 * Returns `"1540"`, `"1480 (P)"`, or `"Unranked"`.
 */
export function formatRatingBadge(
  rating: number | null | undefined,
  isProvisional?: boolean | null,
): string {
  if (rating === null || rating === undefined || !Number.isFinite(rating)) {
    return "Unranked";
  }
  const rounded = Math.round(rating);
  return isProvisional === true ? `${rounded} (P)` : String(rounded);
}

/**
 * Formats a rating transition with signed delta, e.g. `"1540 → 1562 (+22)"` or `"1540 → 1522 (-18)"`.
 */
export function formatRatingDelta(
  before: number,
  after: number,
  delta?: number,
): string {
  const beforeRounded = Math.round(before);
  const afterRounded = Math.round(after);
  const deltaRounded = Math.round(delta ?? afterRounded - beforeRounded);
  const sign = deltaRounded >= 0 ? "+" : "";
  return `${beforeRounded} → ${afterRounded} (${sign}${deltaRounded})`;
}

/**
 * Strips Warfork color codes and escapes Discord markdown control characters
 * (`\`, `*`, `_`, `~`, `` ` ``, `|`, `>`).
 */
export function escapeDiscordMarkdown(text: string): string {
  const plain = stripWarforkColors(text);
  return plain.replace(DISCORD_MARKDOWN_REGEX, (ch) => `\\${ch}`);
}

/**
 * Sanitizes a player name for safe inclusion in Qfusion RCON `say` announcements:
 * strips Warfork color codes, ASCII control characters, and Qfusion command
 * delimiters (`;`, `$`, `"`), collapses whitespace, and truncates to 24 chars.
 */
export function sanitizeRconAnnouncementName(text: string): string {
  const plain = stripWarforkColors(text);
  let cleaned = "";
  for (let i = 0; i < plain.length; i++) {
    const code = plain.charCodeAt(i);
    if (
      code < 32 ||
      code === 127 ||
      code === 59 || // ';'
      code === 36 || // '$'
      code === 34 // '"'
    ) {
      continue;
    }
    cleaned += plain[i];
  }
  const collapsed = cleaned
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, RCON_ANNOUNCEMENT_MAX_NAME_LENGTH)
    .trim();
  return collapsed.length > 0 ? collapsed : "Player";
}
