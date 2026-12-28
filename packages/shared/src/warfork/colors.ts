export interface WarforkColorSegment {
  text: string;
  colorCode: string | null;
}

/**
 * Warfork / Qfusion color palette (^0–^9) tuned for dark-grey surfaces (#1A1D22).
 * ^0 (black) is remapped to #788290 for legibility on dark surfaces.
 */
export const WARFORK_COLOR_MAP: Readonly<Record<string, string>> = {
  "0": "#788290",
  "1": "#E05A5A",
  "2": "#5BB98C",
  "3": "#E8C547",
  "4": "#5BA4E6",
  "5": "#4FD1E8",
  "6": "#D66BD6",
  "7": "#D8DCE2",
  "8": "#E8924A",
  "9": "#939CA8",
};

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(input: string): string {
  return input.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

function isColorDigit(ch: string | undefined): ch is string {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

/**
 * Parses a Warfork string containing ^0–^9 color codes into ordered text segments.
 * Handles escaped double carets (^^ -> literal ^), non-digit carets, and trailing ^ safely.
 */
export function parseWarforkColors(raw: string): WarforkColorSegment[] {
  const segments: WarforkColorSegment[] = [];
  let currentColor: string | null = null;
  let buffer = "";

  const flush = () => {
    if (buffer.length > 0) {
      segments.push({ text: buffer, colorCode: currentColor });
      buffer = "";
    }
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "^" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (isColorDigit(next)) {
        flush();
        currentColor = next;
        i += 1;
        continue;
      }
      if (next === "^") {
        buffer += "^";
        i += 1;
        continue;
      }
    }
    buffer += ch ?? "";
  }

  flush();
  return segments;
}

/**
 * Strips all Warfork ^0–^9 color codes, returning clean plain text.
 */
export function stripWarforkColors(raw: string): string {
  return parseWarforkColors(raw)
    .map((segment) => segment.text)
    .join("");
}

/**
 * Strips Warfork color codes and trims whitespace, falling back to `fallback`
 * when a nickname consists solely of color codes or whitespace (e.g. `"^1"`).
 */
export function resolveCleanPlayerName(
  rawName: string,
  fallback = "Unnamed",
): string {
  const cleaned = stripWarforkColors(rawName).trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Renders a Warfork color-coded string as safe, CSP-compliant HTML using
 * `.wf-c-0`..`.wf-c-9` CSS classes instead of inline `style=` attributes.
 * Escapes HTML entities (&, <, >, ", ') BEFORE wrapping color spans.
 */
export function renderWarforkColorsHtml(raw: string): string {
  return parseWarforkColors(raw)
    .map(({ text, colorCode }) => {
      const escaped = escapeHtml(text);
      if (colorCode === null) {
        return escaped;
      }
      const safeCode = isColorDigit(colorCode) ? colorCode : "7";
      return `<span class="wf-c-${safeCode}">${escaped}</span>`;
    })
    .join("");
}
