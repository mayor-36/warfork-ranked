import { stripWarforkColors } from "../warfork/colors.js";

export const REDACTED_NAME = "[Redacted]";

export const SLUR_CATEGORIES = [
  "hate_speech",
  "ableist",
  "self_harm",
  "custom",
] as const;
export type SlurCategory = (typeof SLUR_CATEGORIES)[number];

export const SLUR_MATCH_MODES = ["substring", "word"] as const;
export type SlurMatchMode = (typeof SLUR_MATCH_MODES)[number];

export interface SlurRuleLike {
  id: number;
  normalizedTerm: string;
  matchMode: SlurMatchMode;
}

export interface SlurMatchResult {
  matched: boolean;
  rule: SlurRuleLike | null;
  normalizedTextI: string;
  normalizedTextL: string;
  allowlistHits: string[];
}

export interface PlayerModerationOverride {
  obscureName: boolean;
  displayNameOverride: string | null;
}

export interface ResolvedPublicPlayerName {
  nameRaw: string;
  nameClean: string;
  isObscured: boolean;
  isSlurRedacted: boolean;
}

const ZERO_WIDTH_CODE_POINTS = new Set<number>([
  0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0xfeff, 0x00ad, 0x034f,
]);
const COMBINING_MARKS_REGEX = /\p{Mn}/gu;

function stripZeroWidth(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (!ZERO_WIDTH_CODE_POINTS.has(code)) {
      out += input[i]!;
    }
  }
  return out;
}

const HOMOGLYPH_MAP: Readonly<Record<string, string>> = {
  // Cyrillic lookalikes (lowercase & uppercase)
  "\u0430": "a",
  "\u0410": "a",
  "\u0432": "b",
  "\u0412": "b",
  "\u0435": "e",
  "\u0415": "e",
  "\u0451": "e",
  "\u0401": "e",
  "\u043d": "h",
  "\u041d": "h",
  "\u0456": "i",
  "\u0406": "i",
  "\u0457": "i",
  "\u0407": "i",
  "\u043a": "k",
  "\u041a": "k",
  "\u04cf": "l",
  "\u04c0": "l",
  "\u043c": "m",
  "\u041c": "m",
  "\u043e": "o",
  "\u041e": "o",
  "\u0440": "p",
  "\u0420": "p",
  "\u0441": "c",
  "\u0421": "c",
  "\u0442": "t",
  "\u0422": "t",
  "\u0443": "y",
  "\u0423": "y",
  "\u0445": "x",
  "\u0425": "x",
  "\u0455": "s",
  "\u0405": "s",
  "\u0458": "j",
  "\u0408": "j",
  // Greek lookalikes
  "\u03b1": "a",
  "\u0391": "a",
  "\u03b2": "b",
  "\u0392": "b",
  "\u03b5": "e",
  "\u0395": "e",
  "\u03b7": "n",
  "\u0397": "h",
  "\u03b9": "i",
  "\u0399": "i",
  "\u03ba": "k",
  "\u039a": "k",
  "\u03bc": "m",
  "\u039c": "m",
  "\u03bd": "v",
  "\u039d": "n",
  "\u03bf": "o",
  "\u039f": "o",
  "\u03c1": "p",
  "\u03a1": "p",
  "\u03c4": "t",
  "\u03a4": "t",
  "\u03c5": "u",
  "\u03a5": "y",
  "\u03c7": "x",
  "\u03a7": "x",
  // Latin-extended / special
  "\u0131": "i",
  "\u0142": "l",
  "\u0141": "l",
  "\u00df": "ss",
  "\u00f8": "o",
  "\u00d8": "o",
  "\u00e6": "ae",
  "\u00c6": "ae",
};

function foldHomoglyphs(input: string): string {
  let out = "";
  for (const ch of input) {
    out += HOMOGLYPH_MAP[ch] ?? ch;
  }
  return out;
}

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    ch === "@" ||
    ch === "$" ||
    ch === "!" ||
    ch === "|" ||
    ch === "+"
  );
}

function foldLeet(
  input: string,
  mapOne: "i" | "l",
  mapBang: "i" | "l" = mapOne,
  mapPipe: "i" | "l" = mapOne,
): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    switch (ch) {
      case "0":
        out += "o";
        break;
      case "1":
        out += mapOne;
        break;
      case "!":
        // Treat trailing/standalone '!' as punctuation rather than a letter
        out += isWordChar(input[i + 1]) ? mapBang : " ";
        break;
      case "|":
        out += mapPipe;
        break;
      case "3":
        out += "e";
        break;
      case "4":
      case "@":
        out += "a";
        break;
      case "5":
      case "$":
        out += "s";
        break;
      case "7":
      case "+":
        out += "t";
        break;
      case "8":
        out += "b";
        break;
      case "9":
        out += "g";
        break;
      default:
        out += ch;
        break;
    }
  }
  return out.replaceAll("ph", "f").replaceAll("vv", "w");
}

function preprocessBase(raw: string): string {
  const stripped = stripWarforkColors(raw);
  const nfkd = stripZeroWidth(
    stripped.normalize("NFKD").replace(COMBINING_MARKS_REGEX, ""),
  );
  return foldHomoglyphs(nfkd).toLowerCase();
}

function tokenizeAlnum(text: string): string[] {
  return text
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

/**
 * Normalizes a human-entered slur rule term into its canonical matcher form.
 */
export function normalizeSlurTerm(
  term: string,
  matchMode: SlurMatchMode,
): string {
  const base = foldLeet(preprocessBase(term), "i");
  const tokens = tokenizeAlnum(base);
  if (matchMode === "substring") {
    return tokens.join("");
  }
  return tokens.join(" ");
}

/**
 * Normalizes a safe allowlist term into its canonical lowercase form.
 */
export function normalizeAllowlistTerm(term: string): string {
  const base = foldLeet(preprocessBase(term), "i");
  return tokenizeAlnum(base).join(" ");
}

/**
 * Matches an entire `token` against `needle` where every run of `k` identical
 * characters in `needle` matches `>= k` consecutive identical characters in `token`.
 */
export function matchesTokenStretched(token: string, needle: string): boolean {
  if (needle.length === 0 || token.length < needle.length) {
    return false;
  }

  let ti = 0;
  let ni = 0;
  const tLen = token.length;
  const nLen = needle.length;

  while (ni < nLen) {
    const ch = needle[ni]!;
    let nCount = 0;
    while (ni < nLen && needle[ni] === ch) {
      ni++;
      nCount++;
    }

    let tCount = 0;
    while (ti < tLen && token[ti] === ch) {
      ti++;
      tCount++;
    }

    if (tCount < nCount) {
      return false;
    }
  }

  return ti === tLen;
}

/**
 * Checks whether `needle` occurs anywhere inside `haystack` with character
 * stretching allowed (each run of `k` chars in `needle` requires `>= k`
 * consecutive chars in `haystack`).
 */
export function containsSubstringStretched(
  haystack: string,
  needle: string,
): boolean {
  if (needle.length === 0 || haystack.length < needle.length) {
    return false;
  }

  const hLen = haystack.length;
  const nLen = needle.length;
  const firstCh = needle[0]!;

  for (let start = 0; start <= hLen - nLen; start++) {
    if (haystack[start] !== firstCh) {
      continue;
    }

    let hi = start;
    let ni = 0;
    let ok = true;

    while (ni < nLen) {
      const ch = needle[ni]!;
      let nCount = 0;
      while (ni < nLen && needle[ni] === ch) {
        ni++;
        nCount++;
      }

      let hCount = 0;
      while (hi < hLen && haystack[hi] === ch) {
        hi++;
        hCount++;
      }

      if (hCount < nCount) {
        ok = false;
        break;
      }
    }

    if (ok) {
      return true;
    }
  }

  return false;
}

function evaluateVariant(
  variantText: string,
  rules: readonly SlurRuleLike[],
  allowSet: ReadonlySet<string>,
  allowCollapsedSet: ReadonlySet<string>,
  allowlistHits: Set<string>,
): SlurRuleLike | null {
  const tokens = tokenizeAlnum(variantText);
  if (tokens.length === 0) {
    return null;
  }

  const fullJoined = tokens.join(" ");
  const fullCollapsed = tokens.join("");
  if (allowSet.has(fullJoined)) {
    allowlistHits.add(fullJoined);
    return null;
  }
  if (allowCollapsedSet.has(fullCollapsed)) {
    allowlistHits.add(fullCollapsed);
    return null;
  }

  const unmaskedTokens: string[] = [];
  for (const tok of tokens) {
    if (allowSet.has(tok) || allowCollapsedSet.has(tok)) {
      allowlistHits.add(tok);
      continue;
    }
    unmaskedTokens.push(tok);
  }

  if (unmaskedTokens.length === 0) {
    return null;
  }

  const collapsed = unmaskedTokens.join("");

  for (const rule of rules) {
    const norm = rule.normalizedTerm;
    if (!norm) {
      continue;
    }

    if (rule.matchMode === "word") {
      const ruleTokens = norm.split(" ").filter(Boolean);
      if (ruleTokens.length === 0 || ruleTokens.length > unmaskedTokens.length) {
        continue;
      }
      for (let i = 0; i <= unmaskedTokens.length - ruleTokens.length; i++) {
        let allMatch = true;
        for (let j = 0; j < ruleTokens.length; j++) {
          if (!matchesTokenStretched(unmaskedTokens[i + j]!, ruleTokens[j]!)) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          return rule;
        }
      }
    } else {
      if (containsSubstringStretched(collapsed, norm)) {
        return rule;
      }
    }
  }

  return null;
}

/**
 * Evaluates arbitrary Warfork player name or chat text against active slur
 * rules and allowlist exceptions.
 */
export function matchSlurText(
  raw: string,
  rules: readonly SlurRuleLike[],
  allowlist: readonly string[] = [],
): SlurMatchResult {
  const base = preprocessBase(raw);
  const variantI = foldLeet(base, "i");
  const variantL = foldLeet(base, "l");
  const normalizedTextI = tokenizeAlnum(variantI).join(" ");
  const normalizedTextL = tokenizeAlnum(variantL).join(" ");

  if (!raw || rules.length === 0) {
    return {
      matched: false,
      rule: null,
      normalizedTextI,
      normalizedTextL,
      allowlistHits: [],
    };
  }

  const allowSet = new Set<string>();
  const allowCollapsedSet = new Set<string>();
  for (const entry of allowlist) {
    const norm = normalizeAllowlistTerm(entry);
    if (norm) {
      allowSet.add(norm);
      allowCollapsedSet.add(norm.replaceAll(" ", ""));
    }
  }

  const allowlistHits = new Set<string>();

  const variants = new Set<string>([
    variantI,
    variantL,
    foldLeet(base, "i", "i", "l"),
    foldLeet(base, "l", "i", "l"),
  ]);

  for (const variant of variants) {
    const matched = evaluateVariant(
      variant,
      rules,
      allowSet,
      allowCollapsedSet,
      allowlistHits,
    );
    if (matched) {
      return {
        matched: true,
        rule: matched,
        normalizedTextI,
        normalizedTextL,
        allowlistHits: [...allowlistHits],
      };
    }
  }

  return {
    matched: false,
    rule: null,
    normalizedTextI,
    normalizedTextL,
    allowlistHits: [...allowlistHits],
  };
}

export function containsSlur(
  raw: string,
  rules: readonly SlurRuleLike[],
  allowlist: readonly string[] = [],
): boolean {
  return matchSlurText(raw, rules, allowlist).matched;
}

/**
 * Resolves a player's publicly displayed name, applying:
 * 1. Manual per-player obscuring (`player_moderation.obscure_name = true`),
 * 2. Automatic slur-rule redaction (`[Redacted]`).
 */
export function resolvePublicPlayerName(params: {
  rawName: string;
  cleanName?: string;
  moderation?: PlayerModerationOverride | null;
  slurRules: readonly SlurRuleLike[];
  slurAllowlist?: readonly string[];
}): ResolvedPublicPlayerName {
  const cleanName = params.cleanName ?? stripWarforkColors(params.rawName);

  if (params.moderation?.obscureName) {
    const custom = params.moderation.displayNameOverride?.trim();
    const label = custom && custom.length > 0 ? custom : REDACTED_NAME;
    return {
      nameRaw: label,
      nameClean: label,
      isObscured: true,
      isSlurRedacted: false,
    };
  }

  const allowlist = params.slurAllowlist ?? [];
  if (
    containsSlur(params.rawName, params.slurRules, allowlist) ||
    (cleanName !== params.rawName &&
      containsSlur(cleanName, params.slurRules, allowlist))
  ) {
    return {
      nameRaw: REDACTED_NAME,
      nameClean: REDACTED_NAME,
      isObscured: false,
      isSlurRedacted: true,
    };
  }

  return {
    nameRaw: params.rawName,
    nameClean: cleanName,
    isObscured: false,
    isSlurRedacted: false,
  };
}
