import { z } from "zod";

export const MAX_CLIP_PRESET_CFG_BYTES = 32 * 1024;
export const MAX_CLIP_PRESET_VALUE_LENGTH = 128;

export const DEFAULT_CLIP_RENDER_PRESET_SLUG = "warfork-ranked-default";
export const DEFAULT_CLIP_RENDER_PRESET_NAME = "Warfork Ranked Default";
export const DEFAULT_CLIP_RENDER_PRESET_DESCRIPTION =
  "Clean broadcast/highlight HUD, bright enemy models, minimal clutter, and normalized game audio.";

export const DEFAULT_CLIP_RENDER_PRESET_CFG = [
  "// Warfork Ranked Default Highlight Preset",
  'set fov "105"',
  'set zoomfov "50"',
  'set s_volume "1"',
  'set s_musicvolume "0"',
  'set cg_showHUD "1"',
  'set cg_showTimer "1"',
  'set cg_showSpeed "1"',
  'set cg_showFPS "0"',
  'set cg_showNet "0"',
  'set cg_showMiniMap "0"',
  'set cg_showAwards "1"',
  'set cg_showObituaries "3"',
  'set cg_showDamageIndicator "1"',
  'set cg_gun "1"',
  'set cg_forceMyTeamAlpha "1"',
  'set cg_teamBETAmodel "bobot"',
  'set cg_teamBETAcolor "0 255 0"',
  'set cg_teamBETAcolorForce "1"',
  'set cg_simpleItems "0"',
  'set r_picmip "0"',
  'set r_gamma "1.1"',
].join("\n");

const ALLOWED_EXACT_CVARS = new Set([
  "fov",
  "zoomfov",
  "s_volume",
  "s_musicvolume",
  "hand",
]);

const ALLOWED_CVAR_PATTERNS = [
  /^cg_[a-z0-9_]+$/i,
  /^r_[a-z0-9_]+$/i,
  /^gl_[a-z0-9_]+$/i,
  /^hud[a-z0-9_]*$/i,
];

const DENYLISTED_CVARS = new Set([
  "gl_driver",
  "gl_extensions",
  "gl_finish",
  "r_multithreading",
  "r_samples",
  "r_fullscreen",
  "r_mode",
  "r_customwidth",
  "r_customheight",
  "r_portalmaps_maxtexsize",
  "r_screenshot_fmtstr",
  "r_screenshot_format",
  "r_subdivisions",
  "r_lodbias",
  "r_maxfps",
  "r_swapinterval",
  "cg_autoaction_demo",
  "cg_autoaction_screenshot",
  "cg_autoaction_spectator",
  "cg_autoaction_stats",
]);

const STRICT_DECIMAL_REGEX = /^\d+(?:\.\d+)?$/;
const BOUNDED_NUMERIC_CVARS: Readonly<Record<string, { min: number; max: number; integer?: boolean; label: string }>> = {
  s_volume: { min: 0, max: 2, label: "Volume cvar" },
  s_musicvolume: { min: 0, max: 2, label: "Volume cvar" },
  fov: { min: 60, max: 140, label: "FOV cvar" },
  zoomfov: { min: 10, max: 120, label: "Zoom FOV cvar" },
  hand: { min: 0, max: 2, integer: true, label: "Hand cvar" },
  r_gamma: { min: 0.5, max: 3, label: "Gamma cvar" },
};

const FORBIDDEN_COMMANDS = new Set([
  "exec",
  "vstr",
  "bind",
  "unbind",
  "unbindall",
  "alias",
  "unalias",
  "connect",
  "reconnect",
  "disconnect",
  "quit",
  "killserver",
  "rcon",
  "cmd",
  "wait",
  "writeconfig",
  "demo",
  "demoavi",
  "demojump",
  "record",
  "stoprecord",
  "screenshot",
  "condump",
  "logfile",
  "cvarlist",
  "setu",
  "sets",
  "toggle",
  "cvar_reset",
]);

export interface ClipPresetCfgEntry {
  cvar: string;
  value: string;
}

export interface ClipPresetCfgError {
  line: number;
  message: string;
}

export type ClipPresetCfgValidationResult =
  | {
      ok: true;
      normalizedCfg: string;
      entries: ClipPresetCfgEntry[];
    }
  | {
      ok: false;
      errors: ClipPresetCfgError[];
    };

export function isAllowedPresetCvar(cvarName: string): boolean {
  const lower = cvarName.toLowerCase();
  if (DENYLISTED_CVARS.has(lower)) {
    return false;
  }
  if (ALLOWED_EXACT_CVARS.has(lower)) {
    return true;
  }
  return ALLOWED_CVAR_PATTERNS.some((pattern) => pattern.test(lower));
}

function hasDisallowedControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0 || code === 127 || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
    if (code === 0x2028 || code === 0x2029) {
      return true;
    }
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      return true;
    }
  }
  return false;
}

function stripTrailingCommentOutsideQuotes(line: string): string {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function tokenizeCfgLine(
  line: string,
): { ok: true; tokens: string[] } | { ok: false; message: string } {
  const tokens: string[] = [];
  let i = 0;
  const len = line.length;

  while (i < len) {
    while (i < len && (line[i] === " " || line[i] === "\t")) {
      i++;
    }
    if (i >= len) {
      break;
    }

    if (line[i] === '"') {
      i++; // skip opening quote
      const start = i;
      while (i < len && line[i] !== '"') {
        i++;
      }
      if (i >= len) {
        return { ok: false, message: "Unterminated quoted string" };
      }
      tokens.push(line.slice(start, i));
      i++; // skip closing quote
      if (i < len && line[i] !== " " && line[i] !== "\t") {
        return {
          ok: false,
          message: "Unexpected characters immediately after closing quote",
        };
      }
    } else {
      const start = i;
      while (i < len && line[i] !== " " && line[i] !== "\t") {
        if (line[i] === '"') {
          return { ok: false, message: "Unexpected quote inside unquoted token" };
        }
        i++;
      }
      tokens.push(line.slice(start, i));
    }
  }

  return { ok: true, tokens };
}

/**
 * Strictly validates a Warfork clip-render preset `.cfg` against the safe
 * visual/audio cvar allowlist, rejecting command injection (`;`, `exec`,
 * `vstr`, `bind`, `connect`, `quit`, `rcon`, `sv_*`, `fs_*`, `vid_*`, etc.).
 */
export function validateClipRenderPresetCfg(
  rawCfg: string,
): ClipPresetCfgValidationResult {
  if (typeof rawCfg !== "string") {
    return {
      ok: false,
      errors: [{ line: 1, message: "Preset configuration must be a string" }],
    };
  }

  if (Buffer.byteLength(rawCfg, "utf8") > MAX_CLIP_PRESET_CFG_BYTES) {
    return {
      ok: false,
      errors: [
        {
          line: 1,
          message: `Preset configuration exceeds ${MAX_CLIP_PRESET_CFG_BYTES} bytes`,
        },
      ],
    };
  }

  if (hasDisallowedControlChars(rawCfg)) {
    return {
      ok: false,
      errors: [
        {
          line: 1,
          message: "Preset configuration contains disallowed control characters",
        },
      ],
    };
  }

  const lines = rawCfg.split(/\r\n|\r|\n/);
  const errors: ClipPresetCfgError[] = [];
  const entries: ClipPresetCfgEntry[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const rawLine = lines[idx] ?? "";
    const trimmed = rawLine.trim();

    if (trimmed.length === 0 || trimmed.startsWith("//")) {
      continue;
    }

    const cleaned = stripTrailingCommentOutsideQuotes(trimmed).trim();
    if (cleaned.length === 0) {
      continue;
    }

    // Reject shell/Qfusion command separators and expansion sequences anywhere on the line
    if (
      cleaned.includes(";") ||
      cleaned.includes("`") ||
      cleaned.includes("|") ||
      cleaned.includes("$")
    ) {
      errors.push({
        line: lineNum,
        message:
          "Line contains forbidden command delimiter or expansion character (;, `, |, $)",
      });
      continue;
    }

    const tokenized = tokenizeCfgLine(cleaned);
    if (!tokenized.ok) {
      errors.push({ line: lineNum, message: tokenized.message });
      continue;
    }

    const tokens = tokenized.tokens;
    if (tokens.length === 0) {
      continue;
    }

    const firstLower = (tokens[0] ?? "").toLowerCase();
    let cvarToken: string;
    let valueToken: string;

    if (firstLower === "set" || firstLower === "seta") {
      if (tokens.length !== 3) {
        errors.push({
          line: lineNum,
          message: `Expected "${firstLower} <cvar> <value>" (got ${tokens.length} tokens)`,
        });
        continue;
      }
      cvarToken = tokens[1] ?? "";
      valueToken = tokens[2] ?? "";
    } else if (FORBIDDEN_COMMANDS.has(firstLower)) {
      errors.push({
        line: lineNum,
        message: `Command "${tokens[0]}" is forbidden in clip render presets`,
      });
      continue;
    } else {
      if (tokens.length !== 2) {
        errors.push({
          line: lineNum,
          message: `Expected "<cvar> <value>" or "set <cvar> <value>" (got ${tokens.length} tokens)`,
        });
        continue;
      }
      cvarToken = tokens[0] ?? "";
      valueToken = tokens[1] ?? "";
    }

    const cvarLower = cvarToken.toLowerCase();
    if (FORBIDDEN_COMMANDS.has(cvarLower)) {
      errors.push({
        line: lineNum,
        message: `Command "${cvarToken}" is forbidden in clip render presets`,
      });
      continue;
    }

    if (!isAllowedPresetCvar(cvarToken)) {
      errors.push({
        line: lineNum,
        message: `Cvar "${cvarToken}" is not in the allowed clip render preset allowlist (cg_*, r_*, gl_*, hud*, fov, zoomfov, s_volume, s_musicvolume, hand)`,
      });
      continue;
    }

    if (valueToken.length > MAX_CLIP_PRESET_VALUE_LENGTH) {
      errors.push({
        line: lineNum,
        message: `Value for "${cvarToken}" exceeds ${MAX_CLIP_PRESET_VALUE_LENGTH} characters`,
      });
      continue;
    }

    if (/[\r\n\\]/.test(valueToken) || valueToken.includes("..") || valueToken.includes("/")) {
      errors.push({
        line: lineNum,
        message: `Value for "${cvarToken}" contains forbidden path separator, traversal, or escape characters`,
      });
      continue;
    }

    const numericRule = BOUNDED_NUMERIC_CVARS[cvarLower];
    if (numericRule) {
      if (!STRICT_DECIMAL_REGEX.test(valueToken)) {
        errors.push({
          line: lineNum,
          message: `${numericRule.label} "${cvarToken}" must be a valid decimal number between ${numericRule.min} and ${numericRule.max}`,
        });
        continue;
      }
      const numVal = Number(valueToken);
      if (
        !Number.isFinite(numVal) ||
        numVal < numericRule.min ||
        numVal > numericRule.max ||
        (numericRule.integer && !Number.isInteger(numVal))
      ) {
        errors.push({
          line: lineNum,
          message: `${numericRule.label} "${cvarToken}" must be a number between ${numericRule.min} and ${numericRule.max}`,
        });
        continue;
      }
    }

    entries.push({ cvar: cvarToken, value: valueToken });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  if (entries.length === 0) {
    return {
      ok: false,
      errors: [
        {
          line: 1,
          message: "Preset configuration must include at least one allowed cvar",
        },
      ],
    };
  }

  const normalizedCfg = entries
    .map((entry) => `set ${entry.cvar} "${entry.value}"`)
    .join("\n");

  return {
    ok: true,
    normalizedCfg,
    entries,
  };
}

const SAFE_PRESET_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const clipRenderPresetUpsertSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        SAFE_PRESET_SLUG_REGEX,
        "Preset slug must be 1-64 lowercase alphanumeric or hyphen characters",
      ),
    name: z
      .string()
      .trim()
      .min(1, "Preset name is required")
      .max(120, "Preset name must be at most 120 characters"),
    description: z
      .string()
      .trim()
      .max(500, "Description must be at most 500 characters")
      .nullable()
      .optional()
      .transform((v) => (!v || v.length === 0 ? null : v)),
    cfgContent: z.string().min(1, "Preset configuration cannot be empty"),
    isDefault: z.boolean().default(false),
    isActive: z.boolean().default(true),
  })
  .strict()
  .transform((data, ctx) => {
    const validated = validateClipRenderPresetCfg(data.cfgContent);
    if (!validated.ok) {
      for (const err of validated.errors.slice(0, 5)) {
        ctx.addIssue({
          code: "custom",
          path: ["cfgContent"],
          message: `Line ${err.line}: ${err.message}`,
        });
      }
      return z.NEVER;
    }
    return {
      ...data,
      cfgContent: validated.normalizedCfg,
    };
  });

export type ClipRenderPresetUpsertInput = z.input<
  typeof clipRenderPresetUpsertSchema
>;
export type ClipRenderPresetUpsert = z.output<
  typeof clipRenderPresetUpsertSchema
>;
