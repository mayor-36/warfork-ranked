import {
  resolveCleanPlayerName,
  stripWarforkColors,
} from "../warfork/colors.js";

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
  0x00ad, // soft hyphen
  0x034f, // combining grapheme joiner
  0x061c, // arabic letter mark
  0x115f, // hangul choseong filler
  0x1160, // hangul jungseong filler
  0x17b4, // khmer vowel inherent aq
  0x17b5, // khmer vowel inherent aa
  0x180e, // mongolian vowel separator
  0x200b, // zero width space
  0x200c, // zero width non-joiner
  0x200d, // zero width joiner
  0x200e, // left-to-right mark
  0x200f, // right-to-left mark
  0x202a, // left-to-right embedding
  0x202b, // right-to-left embedding
  0x202c, // pop directional formatting
  0x202d, // left-to-right override
  0x202e, // right-to-left override
  0x2060, // word joiner
  0x2061,
  0x2062,
  0x2063,
  0x2064,
  0x2065,
  0x2066,
  0x2067,
  0x2068,
  0x2069,
  0x206a,
  0x206b,
  0x206c,
  0x206d,
  0x206e,
  0x206f,
  0x2800, // braille pattern blank
  0x3164, // hangul filler
  0xfe00, // variation selectors
  0xfe01,
  0xfe02,
  0xfe03,
  0xfe04,
  0xfe05,
  0xfe06,
  0xfe07,
  0xfe08,
  0xfe09,
  0xfe0a,
  0xfe0b,
  0xfe0c,
  0xfe0d,
  0xfe0e,
  0xfe0f,
  0xfeff, // BOM / ZWNBSP
  0xffa0, // halfwidth hangul filler
]);
const COMBINING_MARKS_REGEX = /\p{Mn}/gu;

function stripZeroWidth(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.codePointAt(0);
    if (
      code !== undefined &&
      !ZERO_WIDTH_CODE_POINTS.has(code) &&
      !(code >= 0xe0000 && code <= 0xe007f) &&
      !(code >= 0xe0100 && code <= 0xe01ef)
    ) {
      out += ch;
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
  "\u0501": "d",
  // Armenian lookalikes
  "\u0578": "n",
  "\u057c": "n",
  "\u0585": "o",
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
  // Latin-extended & IPA lookalikes
  "\u0131": "i",
  "\u0142": "l",
  "\u0141": "l",
  "\u00df": "ss",
  "\u00f8": "o",
  "\u00d8": "o",
  "\u00e6": "ae",
  "\u00c6": "ae",
  "\u0111": "d",
  "\u0110": "d",
  "\u00f0": "d",
  "\u00d0": "d",
  "\u014b": "n",
  "\u017f": "s",
  "\u0261": "g",
  "\u0251": "a",
  "\u0269": "i",
  // Currency & symbol homoglyphs
  "\u20ac": "e", // €
  "\u00a3": "l", // £
  "\u00a5": "y", // ¥
  "\u00a2": "c", // ¢
  "\u00a9": "c", // ©
  "\u00ae": "r", // ®
  "\u00a7": "s", // §
  "\u00b5": "u", // µ
  // Unicode Small Caps (not folded by NFKD)
  "\u1d00": "a", // ᴀ
  "\u0299": "b", // ʙ
  "\u1d04": "c", // ᴄ
  "\u1d05": "d", // ᴅ
  "\u1d07": "e", // ᴇ
  "\ua730": "f", // ꜰ
  "\u0262": "g", // ɢ
  "\u029c": "h", // ʜ
  "\u026a": "i", // ɪ
  "\u1d0a": "j", // ᴊ
  "\u1d0b": "k", // ᴋ
  "\u029f": "l", // ʟ
  "\u1d0d": "m", // ᴍ
  "\u0274": "n", // ɴ
  "\u1d0f": "o", // ᴏ
  "\u1d18": "p", // ᴘ
  "\u01eb": "q", // ǫ
  "\ua7af": "q", // ꞯ
  "\u0280": "r", // ʀ
  "\ua731": "s", // ꜱ
  "\u1d1b": "t", // ᴛ
  "\u1d1c": "u", // ᴜ
  "\u1d20": "v", // ᴠ
  "\u1d21": "w", // ᴡ
  "\u028f": "y", // ʏ
  "\u1d22": "z", // ᴢ
  // Unicode censor/redaction blocks & bullets -> canonical '*'
  "\u2022": "*", // •
  "\u25cf": "*", // ●
  "\u25a0": "*", // ■
  "\u25aa": "*", // ▪
  "\u2588": "*", // █
  "\u2593": "*", // ▓
  "\u2592": "*", // ▒
  "\u2591": "*", // ░
  "\u00d7": "*", // ×
  "\u2217": "*", // ∗
  "\u2731": "*", // ✱
  "\u2733": "*", // ✳
  "\u2605": "*", // ★
  "\u2606": "*", // ☆
};

function foldHomoglyphs(input: string): string {
  let out = "";
  for (const ch of input) {
    const mapped = HOMOGLYPH_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      // Circled Ⓐ-Ⓩ (U+24B6..U+24CF)
      if (cp >= 0x24b6 && cp <= 0x24cf) {
        out += String.fromCharCode(97 + (cp - 0x24b6));
        continue;
      }
      // Circled ⓐ-ⓩ (U+24D0..U+24E9)
      if (cp >= 0x24d0 && cp <= 0x24e9) {
        out += String.fromCharCode(97 + (cp - 0x24d0));
        continue;
      }
      // Squared 🄰-🅉 (U+1F130..U+1F149)
      if (cp >= 0x1f130 && cp <= 0x1f149) {
        out += String.fromCharCode(97 + (cp - 0x1f130));
        continue;
      }
      // Negative Circled 🅐-🅩 (U+1F150..U+1F169)
      if (cp >= 0x1f150 && cp <= 0x1f169) {
        out += String.fromCharCode(97 + (cp - 0x1f150));
        continue;
      }
      // Negative Squared 🅰-🆉 (U+1F170..U+1F189)
      if (cp >= 0x1f170 && cp <= 0x1f189) {
        out += String.fromCharCode(97 + (cp - 0x1f170));
        continue;
      }
      // Regional Indicators 🇦-🇿 (U+1F1E6..U+1F1FF)
      if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
        out += String.fromCharCode(97 + (cp - 0x1f1e6));
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function isAsciiLetter(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isCensorAdjacentWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    ch === "@" ||
    ch === "$" ||
    ch === "!" ||
    ch === "|" ||
    ch === "+" ||
    ch === "*" ||
    ch === "#"
  );
}

/**
 * Normalizes `#` (when adjacent to an ASCII letter or `*`) and strictly
 * internal `?` (preceded and followed by word-like chars) into canonical `*`
 * BEFORE digit-to-letter leet folding so `#1` / `Player #42` / `hey?` stay safe.
 */
function normalizeCensorSymbols(casePreserved: string): string {
  let out = "";
  const len = casePreserved.length;
  for (let i = 0; i < len; i++) {
    const ch = casePreserved[i]!;
    if (ch === "#") {
      const prev = i > 0 ? casePreserved[i - 1] : undefined;
      const next = i + 1 < len ? casePreserved[i + 1] : undefined;
      if (
        isAsciiLetter(prev) ||
        prev === "*" ||
        prev === "#" ||
        isAsciiLetter(next) ||
        next === "*" ||
        next === "#"
      ) {
        // Only treat `#` run as wildcard if at least one neighbor of the run is a letter or `*`
        let runEnd = i;
        while (runEnd + 1 < len && casePreserved[runEnd + 1] === "#") {
          runEnd++;
        }
        const beforeRun = i > 0 ? casePreserved[i - 1] : undefined;
        const afterRun = runEnd + 1 < len ? casePreserved[runEnd + 1] : undefined;
        if (
          isAsciiLetter(beforeRun) ||
          beforeRun === "*" ||
          isAsciiLetter(afterRun) ||
          afterRun === "*"
        ) {
          out += "*".repeat(runEnd - i + 1);
          i = runEnd;
          continue;
        }
      }
      out += ch;
      continue;
    }
    if (ch === "?") {
      let runEnd = i;
      while (runEnd + 1 < len && casePreserved[runEnd + 1] === "?") {
        runEnd++;
      }
      const beforeRun = i > 0 ? casePreserved[i - 1] : undefined;
      const afterRun = runEnd + 1 < len ? casePreserved[runEnd + 1] : undefined;
      if (isCensorAdjacentWordChar(beforeRun) && isCensorAdjacentWordChar(afterRun)) {
        out += "*".repeat(runEnd - i + 1);
        i = runEnd;
        continue;
      }
      out += "?".repeat(runEnd - i + 1);
      i = runEnd;
      continue;
    }
    out += ch;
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
    ch === "+" ||
    ch === "*"
  );
}

function foldLeet(
  input: string,
  mapOne: "i" | "l",
  mapBang: "i" | "l" = mapOne,
  mapPipe: "i" | "l" = mapOne,
  mapCaretToA = false,
): string {
  let out = "";
  const len = input.length;
  for (let i = 0; i < len; i++) {
    // Multi-character ASCII art lookalikes (longest first)
    if (i + 3 < len) {
      const s4 = input.slice(i, i + 4);
      if (s4 === "/\\/\\" || s4 === "|\\/|") {
        out += "m";
        i += 3;
        continue;
      }
      if (s4 === "\\/\\/") {
        out += "w";
        i += 3;
        continue;
      }
    }
    if (i + 2 < len) {
      const s3 = input.slice(i, i + 3);
      if (s3 === "|\\|") {
        out += "n";
        i += 2;
        continue;
      }
      if (s3 === "|_|") {
        out += "u";
        i += 2;
        continue;
      }
      if (s3 === "|-|") {
        out += "h";
        i += 2;
        continue;
      }
    }
    if (i + 1 < len) {
      const s2 = input.slice(i, i + 2);
      if (s2 === "/\\") {
        out += "a";
        i += 1;
        continue;
      }
      if (s2 === "\\/") {
        out += "v";
        i += 1;
        continue;
      }
      if (s2 === "|<") {
        out += "k";
        i += 1;
        continue;
      }
      if (s2 === "|)") {
        out += "d";
        i += 1;
        continue;
      }
      if (s2 === "|3") {
        out += "b";
        i += 1;
        continue;
      }
      if (s2 === "()") {
        out += "o";
        i += 1;
        continue;
      }
    }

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
      case "6":
        out += "g";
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
      case "^":
        out += mapCaretToA ? "a" : "^";
        break;
      default:
        out += ch;
        break;
    }
  }
  return out
    .replaceAll("ph", "f")
    .replaceAll("vv", "w")
    .replaceAll("qq", "gg");
}

function preprocessCasePreserving(raw: string): string {
  const stripped = stripWarforkColors(raw);
  const nfkd = stripZeroWidth(
    stripped.normalize("NFKD").replace(COMBINING_MARKS_REGEX, ""),
  );
  return foldHomoglyphs(nfkd);
}

function preprocessBase(raw: string): string {
  return preprocessCasePreserving(raw).toLowerCase();
}

function tokenizeAlnum(text: string): string[] {
  return text
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function tokenizeWildcard(text: string): string[] {
  return text
    .split(/[^a-z0-9*]+/)
    .filter((token) => token.length > 0);
}

function trimOuterStars(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && token[start] === "*") start++;
  while (end > start && token[end - 1] === "*") end--;
  return token.slice(start, end);
}

function collapseStars(input: string): string {
  let out = "";
  let prevStar = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "*") {
      if (!prevStar) {
        out += "*";
        prevStar = true;
      }
    } else {
      out += ch;
      prevStar = false;
    }
  }
  return out;
}

function isAllStars(token: string): boolean {
  if (token.length === 0) return false;
  for (let i = 0; i < token.length; i++) {
    if (token[i] !== "*") return false;
  }
  return true;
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
    if (start > 0 && haystack[start - 1] === firstCh) {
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

function matchesTokenWildcardCore(tok: string, needle: string): boolean {
  const nLen = needle.length;
  if (nLen < 3 || tok.length < 3 || !tok.includes("*")) {
    return false;
  }

  // 1. Exact-length star check (handles n****r, f****t, r****d, n***a, d**e, etc.)
  if (
    tok.length === nLen &&
    nLen >= 4 &&
    tok[0] === needle[0] &&
    tok[nLen - 1] === needle[nLen - 1]
  ) {
    let stars = 0;
    let lit = 0;
    let exactOk = true;
    for (let i = 0; i < nLen; i++) {
      const ch = tok[i]!;
      if (ch === "*") {
        stars++;
      } else if (ch === needle[i]) {
        lit++;
      } else {
        exactOk = false;
        break;
      }
    }
    if (exactOk && stars >= 1 && lit >= 2) {
      return true;
    }
  }

  // 2. Collapsed-star stretched DP (O(P * N))
  const cpat = collapseStars(tok);
  const pLen = cpat.length;
  if (pLen > 160 || nLen > 80) {
    return false;
  }

  let cur = new Int32Array(nLen + 1).fill(-1);
  let nxt = new Int32Array(nLen + 1).fill(-1);
  cur[0] = 0;

  for (let pi = 0; pi < pLen; pi++) {
    nxt.fill(-1);
    const pch = cpat[pi]!;
    if (pch === "*") {
      let runningMax = -1;
      for (let ni = 0; ni < nLen; ni++) {
        const best = cur[ni]!;
        if (best > runningMax) {
          runningMax = best;
        }
        if (runningMax >= 0 && runningMax > nxt[ni + 1]!) {
          nxt[ni + 1] = runningMax;
        }
      }
    } else {
      for (let ni = 0; ni <= nLen; ni++) {
        const best = cur[ni]!;
        if (best < 0) continue;
        if (ni < nLen && needle[ni] === pch) {
          if (best + 1 > nxt[ni + 1]!) {
            nxt[ni + 1] = best + 1;
          }
        }
        if (ni > 0 && pi > 0 && needle[ni - 1] === pch && cpat[pi - 1] === pch) {
          if (best > nxt[ni]!) {
            nxt[ni] = best;
          }
        }
      }
    }
    const tmp = cur;
    cur = nxt;
    nxt = tmp;
  }

  const lit = cur[nLen]!;
  if (lit < 0) {
    return false;
  }

  const firstLit = cpat[0] === needle[0];
  const lastLit = cpat[pLen - 1] === needle[nLen - 1];

  if (nLen === 3) {
    return firstLit && lastLit && lit >= 2;
  }
  if (nLen === 4) {
    return firstLit && lastLit && lit >= 3;
  }
  if (firstLit) {
    return lit >= 3 && lit * 2 >= nLen;
  }
  return nLen >= 6 && lastLit && lit >= nLen - 1;
}

/**
 * Matches a whole token containing `*` wildcards against `needle` using
 * polynomial-time DP with strict false-positive guardrails.
 */
export function matchesTokenWildcard(rawTok: string, needle: string): boolean {
  if (needle.length < 3 || rawTok.length < 3 || !rawTok.includes("*")) {
    return false;
  }

  // Guard against decorative outer stars like *** or **gg** or *ag*
  if (rawTok.startsWith("*") && rawTok.endsWith("*")) {
    const inner = trimOuterStars(rawTok);
    if (!inner.includes("*")) {
      return false;
    }
    return matchesTokenWildcardCore(inner, needle);
  }

  return matchesTokenWildcardCore(rawTok, needle);
}

/**
 * Checks whether `needle` (length >= 5) matches as a wildcard substring inside
 * `rawHaystack`, requiring literal start & end, at least one `*` consumed
 * inside the match, and `lit >= 4 && lit * 3 >= needle.length * 2`.
 */
function containsSubstringWildcardWindow(
  cpat: string,
  needle: string,
): boolean {
  const pLen = cpat.length;
  const nLen = needle.length;
  const firstCh = needle[0]!;
  const lastCh = needle[nLen - 1]!;
  let noStar = new Int32Array(nLen + 1);
  let withStar = new Int32Array(nLen + 1);
  let nextNoStar = new Int32Array(nLen + 1);
  let nextWithStar = new Int32Array(nLen + 1);

  for (let start = 0; start < pLen; start++) {
    if (cpat[start] !== firstCh) {
      continue;
    }
    if (start > 0 && cpat[start - 1] === firstCh) {
      continue;
    }
    if (pLen - start < 4) {
      break;
    }

    noStar.fill(-1);
    withStar.fill(-1);
    noStar[1] = 1;

    for (let pi = start + 1; pi < pLen; pi++) {
      nextNoStar.fill(-1);
      nextWithStar.fill(-1);
      const pch = cpat[pi]!;
      let anyReachable = false;

      if (pch === "*") {
        let runningMax = -1;
        for (let ni = 1; ni < nLen; ni++) {
          const best = Math.max(noStar[ni]!, withStar[ni]!);
          if (best > runningMax) {
            runningMax = best;
          }
          if (runningMax >= 0 && runningMax > nextWithStar[ni + 1]!) {
            nextWithStar[ni + 1] = runningMax;
            anyReachable = true;
          }
        }
      } else {
        for (let ni = 1; ni <= nLen; ni++) {
          const ns = noStar[ni]!;
          if (ns >= 0) {
            if (ni < nLen && needle[ni] === pch) {
              if (ns + 1 > nextNoStar[ni + 1]!) {
                nextNoStar[ni + 1] = ns + 1;
                anyReachable = true;
              }
            }
            if (pi > start && needle[ni - 1] === pch && cpat[pi - 1] === pch) {
              if (ns > nextNoStar[ni]!) {
                nextNoStar[ni] = ns;
                anyReachable = true;
              }
            }
          }

          const ws = withStar[ni]!;
          if (ws >= 0) {
            if (ni < nLen && needle[ni] === pch) {
              const newLit = ws + 1;
              if (
                ni + 1 === nLen &&
                pch === lastCh &&
                newLit >= 4 &&
                newLit * 3 >= nLen * 2
              ) {
                return true;
              }
              if (newLit > nextWithStar[ni + 1]!) {
                nextWithStar[ni + 1] = newLit;
                anyReachable = true;
              }
            }
            if (pi > start && needle[ni - 1] === pch && cpat[pi - 1] === pch) {
              if (ws > nextWithStar[ni]!) {
                nextWithStar[ni] = ws;
                anyReachable = true;
              }
            }
          }
        }
      }

      if (!anyReachable) {
        break;
      }

      const tmpNs = noStar;
      noStar = nextNoStar;
      nextNoStar = tmpNs;

      const tmpWs = withStar;
      withStar = nextWithStar;
      nextWithStar = tmpWs;
    }
  }

  return false;
}

export function containsSubstringWildcard(
  rawHaystack: string,
  needle: string,
): boolean {
  const nLen = needle.length;
  if (nLen < 5 || rawHaystack.length < 5 || !rawHaystack.includes("*")) {
    return false;
  }

  const cpat = collapseStars(rawHaystack);
  const pLen = cpat.length;
  if (nLen > 80) {
    return false;
  }
  if (pLen <= 256) {
    return containsSubstringWildcardWindow(cpat, needle);
  }
  // For longer strings, scan bounded overlapping windows around '*' positions (capped at 4096 chars)
  const bounded = pLen > 4096 ? cpat.slice(0, 4096) : cpat;
  const radius = Math.min(128, nLen * 2 + 16);
  let lastWindowEnd = -1;
  for (let i = 0; i < bounded.length; i++) {
    if (bounded[i] !== "*") continue;
    const winStart = Math.max(0, i - radius);
    const winEnd = Math.min(bounded.length, i + radius);
    if (winEnd <= lastWindowEnd) continue;
    lastWindowEnd = winEnd;
    if (containsSubstringWildcardWindow(bounded.slice(winStart, winEnd), needle)) {
      return true;
    }
  }
  return false;
}

function matchWordRulesAgainstTokens(
  tokens: readonly string[],
  rules: readonly SlurRuleLike[],
  allowWildcard: boolean,
): SlurRuleLike | null {
  if (tokens.length === 0) return null;
  for (const rule of rules) {
    if (rule.matchMode !== "word" || !rule.normalizedTerm) continue;
    const ruleTokens = rule.normalizedTerm.split(" ").filter(Boolean);
    if (ruleTokens.length === 0 || ruleTokens.length > tokens.length) continue;

    for (let i = 0; i <= tokens.length - ruleTokens.length; i++) {
      let allMatch = true;
      let hasWildcardInSpan = false;
      for (let j = 0; j < ruleTokens.length; j++) {
        const tok = tokens[i + j]!;
        const rTok = ruleTokens[j]!;
        if (tok.includes("*")) {
          hasWildcardInSpan = true;
          if (!allowWildcard || !matchesTokenWildcard(tok, rTok)) {
            allMatch = false;
            break;
          }
        } else if (!matchesTokenStretched(tok, rTok)) {
          allMatch = false;
          break;
        }
      }
      if (allMatch && (!allowWildcard || hasWildcardInSpan)) {
        return rule;
      }
    }
  }
  return null;
}

function computeMaxAllowWords(allowSet: ReadonlySet<string>): number {
  let maxWords = 1;
  for (const term of allowSet) {
    let words = 1;
    for (let i = 0; i < term.length; i++) {
      if (term.charCodeAt(i) === 32) {
        words++;
      }
    }
    if (words > maxWords) {
      maxWords = words;
    }
  }
  return maxWords;
}

function getAllowCandidateToken(
  token: string,
  isWildcardTokens: boolean,
): string | null {
  if (!isWildcardTokens || !token.includes("*")) {
    return token;
  }
  const trimmed = trimOuterStars(token);
  if (trimmed.length === 0 || trimmed.includes("*")) {
    return null;
  }
  return trimmed;
}

function maskAllowlistedTokenSpans(
  tokens: readonly string[],
  allowSet: ReadonlySet<string>,
  allowCollapsedSet: ReadonlySet<string>,
  allowlistHits: Set<string>,
  isWildcardTokens: boolean,
): string[] {
  const maxAllowWords = computeMaxAllowWords(allowSet);
  const unmasked: string[] = [];
  let i = 0;

  while (i < tokens.length) {
    let matchedSpanLen = 0;
    if (maxAllowWords > 1) {
      const limit = Math.min(maxAllowWords, tokens.length - i);
      for (let len = limit; len >= 2; len--) {
        const spanCandidates: string[] = [];
        let allValid = true;
        for (let k = 0; k < len; k++) {
          const cand = getAllowCandidateToken(
            tokens[i + k]!,
            isWildcardTokens,
          );
          if (cand === null) {
            allValid = false;
            break;
          }
          spanCandidates.push(cand);
        }
        if (!allValid) {
          continue;
        }
        const spanJoined = spanCandidates.join(" ");
        const spanCollapsed = spanCandidates.join("");
        if (allowSet.has(spanJoined)) {
          allowlistHits.add(spanJoined);
          matchedSpanLen = len;
          break;
        }
        if (allowCollapsedSet.has(spanCollapsed)) {
          allowlistHits.add(spanCollapsed);
          matchedSpanLen = len;
          break;
        }
      }
    }

    if (matchedSpanLen > 0) {
      i += matchedSpanLen;
      continue;
    }

    const tok = tokens[i]!;
    const singleCand = getAllowCandidateToken(tok, isWildcardTokens);
    if (
      singleCand !== null &&
      (allowSet.has(singleCand) || allowCollapsedSet.has(singleCand))
    ) {
      allowlistHits.add(singleCand);
      i += 1;
      continue;
    }

    unmasked.push(tok);
    i += 1;
  }

  return unmasked;
}

function evaluateVariant(
  variantText: string,
  rules: readonly SlurRuleLike[],
  allowSet: ReadonlySet<string>,
  allowCollapsedSet: ReadonlySet<string>,
  allowlistHits: Set<string>,
): SlurRuleLike | null {
  const tokens = tokenizeAlnum(variantText);

  if (tokens.length > 0) {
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

    const unmaskedTokens = maskAllowlistedTokenSpans(
      tokens,
      allowSet,
      allowCollapsedSet,
      allowlistHits,
      false,
    );

    if (unmaskedTokens.length > 0) {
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

      // Spaced single-char runs for word rules (e.g. "k y s", "f a g", "g o d i e")
      let runIdx = 0;
      while (runIdx < unmaskedTokens.length) {
        if (unmaskedTokens[runIdx]!.length !== 1) {
          runIdx++;
          continue;
        }
        let runEnd = runIdx;
        while (
          runEnd + 1 < unmaskedTokens.length &&
          unmaskedTokens[runEnd + 1]!.length === 1
        ) {
          runEnd++;
        }
        const runLen = runEnd - runIdx + 1;
        if (runLen >= 2) {
          const runWord = unmaskedTokens.slice(runIdx, runEnd + 1).join("");
          if (!allowSet.has(runWord) && !allowCollapsedSet.has(runWord)) {
            for (const rule of rules) {
              if (rule.matchMode !== "word" || !rule.normalizedTerm) continue;
              const ruleTokens = rule.normalizedTerm.split(" ").filter(Boolean);
              if (ruleTokens.length === 1) {
                if (matchesTokenStretched(runWord, ruleTokens[0]!)) {
                  return rule;
                }
              } else if (ruleTokens.length > 1 && runLen >= 3) {
                if (matchesTokenStretched(runWord, ruleTokens.join(""))) {
                  return rule;
                }
              }
            }
          }
        }
        runIdx = runEnd + 1;
      }

      // Intra-word punctuation collapse for word rules (e.g. "f.a.g", "f.ag", "k-y-s", "g.o d.i.e")
      // Mask only allowlisted subtokens instead of dropping the whole chunk (prevents allowlist poisoning).
      const wsChunks = variantText.split(/\s+/).filter(Boolean);
      const wsCollapsedTokens: string[] = [];
      for (const chunk of wsChunks) {
        const subTokens = tokenizeAlnum(chunk);
        if (subTokens.length === 0) continue;
        const fullJoined = subTokens.join("");
        if (allowSet.has(fullJoined) || allowCollapsedSet.has(fullJoined)) {
          continue;
        }
        const filtered = subTokens.filter(
          (st) => !allowSet.has(st) && !allowCollapsedSet.has(st),
        );
        if (filtered.length === 0) continue;
        const joined = filtered.join("");
        if (allowSet.has(joined) || allowCollapsedSet.has(joined)) continue;
        wsCollapsedTokens.push(joined);
      }
      const wsWordHit = matchWordRulesAgainstTokens(wsCollapsedTokens, rules, false);
      if (wsWordHit) {
        return wsWordHit;
      }
    }
  }

  // Wildcard pass (only runs when '*' is present in variantText)
  if (!variantText.includes("*")) {
    return null;
  }

  const wTokens = tokenizeWildcard(variantText);
  if (wTokens.length === 0) {
    return null;
  }

  const unmaskedWTokens = maskAllowlistedTokenSpans(
    wTokens,
    allowSet,
    allowCollapsedSet,
    allowlistHits,
    true,
  );

  if (unmaskedWTokens.length === 0) {
    return null;
  }

  // Single-char / star-only token runs (e.g. "n * g g e r" -> "n*gger", "f * g" -> "f*g")
  const singleCharRunWTokens: string[] = [];
  {
    let i = 0;
    while (i < unmaskedWTokens.length) {
      const tok = unmaskedWTokens[i]!;
      if (tok.length !== 1 && !isAllStars(tok)) {
        i++;
        continue;
      }
      let end = i;
      while (
        end + 1 < unmaskedWTokens.length &&
        (unmaskedWTokens[end + 1]!.length === 1 || isAllStars(unmaskedWTokens[end + 1]!))
      ) {
        end++;
      }
      if (end - i + 1 >= 2) {
        const joined = unmaskedWTokens.slice(i, end + 1).join("");
        if (joined.includes("*")) {
          singleCharRunWTokens.push(joined);
        }
      }
      i = end + 1;
    }
  }

  // Intra-word punctuation collapse preserving '*' (e.g. "n.*.g.g.e.r" -> "n*gger", "f.*.g" -> "f*g")
  // Mask only allowlisted subtokens instead of dropping the whole chunk.
  const wsCollapsedWTokens: string[] = [];
  for (const chunk of variantText.split(/\s+/).filter(Boolean)) {
    const wSubs = tokenizeWildcard(chunk);
    if (wSubs.length === 0) continue;
    const filteredW = wSubs.filter((wt) => {
      const cand = getAllowCandidateToken(wt, true);
      return !(cand !== null && (allowSet.has(cand) || allowCollapsedSet.has(cand)));
    });
    if (filteredW.length === 0) continue;
    const joined = filteredW.join("");
    const trimmed = trimOuterStars(joined);
    if (
      trimmed.length > 0 &&
      !trimmed.includes("*") &&
      (allowSet.has(trimmed) || allowCollapsedSet.has(trimmed))
    ) {
      continue;
    }
    wsCollapsedWTokens.push(joined);
  }

  // 1. Word rules with wildcards
  const wWordHit1 = matchWordRulesAgainstTokens(unmaskedWTokens, rules, true);
  if (wWordHit1) return wWordHit1;

  const wWordHit2 = matchWordRulesAgainstTokens(wsCollapsedWTokens, rules, true);
  if (wWordHit2) return wWordHit2;

  for (const runTok of singleCharRunWTokens) {
    for (const rule of rules) {
      if (rule.matchMode !== "word" || !rule.normalizedTerm) continue;
      const ruleTokens = rule.normalizedTerm.split(" ").filter(Boolean);
      if (ruleTokens.length === 1) {
        if (matchesTokenWildcard(runTok, ruleTokens[0]!)) {
          return rule;
        }
      } else if (ruleTokens.length > 1) {
        if (matchesTokenWildcard(runTok, ruleTokens.join(""))) {
          return rule;
        }
      }
    }
  }

  // 2. Substring rules with wildcards
  const candidateWildcardTokens = new Set<string>();
  for (const t of unmaskedWTokens) {
    if (t.includes("*")) candidateWildcardTokens.add(t);
  }
  for (const t of wsCollapsedWTokens) {
    if (t.includes("*")) candidateWildcardTokens.add(t);
  }
  for (const t of singleCharRunWTokens) {
    if (t.includes("*")) candidateWildcardTokens.add(t);
  }

  const longCollapsed = unmaskedWTokens
    .filter((t) => !isAllStars(t))
    .join("");

  for (const rule of rules) {
    if (rule.matchMode !== "substring" || !rule.normalizedTerm) continue;
    const norm = rule.normalizedTerm;

    for (const tok of candidateWildcardTokens) {
      if (matchesTokenWildcard(tok, norm) || containsSubstringWildcard(tok, norm)) {
        return rule;
      }
    }

    if (norm.length >= 8 && longCollapsed.includes("*")) {
      if (containsSubstringWildcard(longCollapsed, norm)) {
        return rule;
      }
    }
  }

  return null;
}

function maskAllowlistedInCaseBase(
  caseBase: string,
  allowSet: ReadonlySet<string>,
  allowCollapsedSet: ReadonlySet<string>,
): string {
  const fullTokens = tokenizeAlnum(caseBase.toLowerCase());
  if (fullTokens.length === 0) return "";
  if (
    allowSet.has(fullTokens.join(" ")) ||
    allowCollapsedSet.has(fullTokens.join(""))
  ) {
    return "";
  }

  const wordMatches: Array<{ start: number; end: number; lower: string }> = [];
  for (const match of caseBase.matchAll(/[A-Za-z0-9]+/g)) {
    if (match.index === undefined) continue;
    wordMatches.push({
      start: match.index,
      end: match.index + match[0].length,
      lower: match[0].toLowerCase(),
    });
  }
  if (wordMatches.length === 0) return caseBase;

  const maxAllowWords = computeMaxAllowWords(allowSet);
  const maskedIndices = new Set<number>();
  let idx = 0;
  while (idx < wordMatches.length) {
    let matchedLen = 0;
    if (maxAllowWords > 1) {
      const limit = Math.min(maxAllowWords, wordMatches.length - idx);
      for (let len = limit; len >= 2; len--) {
        const slice = wordMatches.slice(idx, idx + len).map((w) => w.lower);
        if (
          allowSet.has(slice.join(" ")) ||
          allowCollapsedSet.has(slice.join(""))
        ) {
          matchedLen = len;
          break;
        }
      }
    }
    if (matchedLen > 0) {
      for (let k = 0; k < matchedLen; k++) {
        maskedIndices.add(idx + k);
      }
      idx += matchedLen;
      continue;
    }
    const lower = wordMatches[idx]!.lower;
    if (allowSet.has(lower) || allowCollapsedSet.has(lower)) {
      maskedIndices.add(idx);
    }
    idx += 1;
  }

  if (maskedIndices.size === 0) return caseBase;
  let out = "";
  let cursor = 0;
  for (let i = 0; i < wordMatches.length; i++) {
    if (!maskedIndices.has(i)) continue;
    const wm = wordMatches[i]!;
    out += caseBase.slice(cursor, wm.start) + " ";
    cursor = wm.end;
  }
  out += caseBase.slice(cursor);
  return out;
}

interface CompiledAllowlist {
  allowSet: Set<string>;
  allowCollapsedSet: Set<string>;
  length: number;
}

const compiledAllowlistCache = new WeakMap<readonly string[], CompiledAllowlist>();

function getCompiledAllowlist(allowlist: readonly string[]): CompiledAllowlist {
  const cached = compiledAllowlistCache.get(allowlist);
  if (cached && cached.length === allowlist.length) {
    return cached;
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
  const compiled: CompiledAllowlist = {
    allowSet,
    allowCollapsedSet,
    length: allowlist.length,
  };
  compiledAllowlistCache.set(allowlist, compiled);
  return compiled;
}

const MAX_SLUR_INPUT_CHARS = 4096;

/**
 * Evaluates arbitrary Warfork player name or chat text against active slur
 * rules and allowlist exceptions.
 */
export function matchSlurText(
  rawInput: string,
  rules: readonly SlurRuleLike[],
  allowlist: readonly string[] = [],
): SlurMatchResult {
  const raw = rawInput.length > MAX_SLUR_INPUT_CHARS ? rawInput.slice(0, MAX_SLUR_INPUT_CHARS) : rawInput;
  const hasBidiRlo = raw.includes("\u202e");
  const caseBase = normalizeCensorSymbols(preprocessCasePreserving(raw));
  const base = caseBase.toLowerCase();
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

  const { allowSet, allowCollapsedSet } = getCompiledAllowlist(allowlist);

  const allowlistHits = new Set<string>();

  const variants = new Set<string>([
    variantI,
    variantL,
    foldLeet(base, "i", "i", "l"),
    foldLeet(base, "l", "i", "l"),
  ]);

  // Surviving caret '^' -> 'a' (after Warfork color codes stripped), evaluated AFTER primary passes
  if (base.includes("^")) {
    variants.add(foldLeet(base, "i", "i", "l", true));
    variants.add(foldLeet(base, "l", "i", "l", true));
  }

  // Visual I / l confusable passes (pre-lowercase, with allowlisted base words already masked)
  const confusableBase =
    caseBase.includes("l") || caseBase.includes("I")
      ? maskAllowlistedInCaseBase(caseBase, allowSet, allowCollapsedSet)
      : "";
  if (confusableBase.includes("l")) {
    const lToI = confusableBase.replaceAll("l", "i").toLowerCase();
    variants.add(foldLeet(lToI, "i", "i", "l"));
    variants.add(foldLeet(lToI, "i", "i", "i"));
  }
  if (confusableBase.includes("I")) {
    const iToL = confusableBase.replaceAll("I", "l").toLowerCase();
    variants.add(foldLeet(iToL, "i", "i", "l"));
    variants.add(foldLeet(iToL, "l", "i", "l"));
  }

  // Bidi Right-to-Left Override (\u202E) reversal check
  if (hasBidiRlo) {
    const revBase = [...caseBase].reverse().join("").toLowerCase();
    variants.add(foldLeet(revBase, "i", "i", "l"));
    variants.add(foldLeet(revBase, "l", "i", "l"));
  }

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
 * 2. Optional player-selected preferred display name (`player_profiles.preferred_name_raw`)
 *    when non-empty and clean against active slur rules,
 * 3. Ingested in-game name with automatic slur-rule redaction (`[Redacted]`).
 */
export function resolvePublicPlayerName(params: {
  rawName: string;
  cleanName?: string;
  preferredNameRaw?: string | null;
  preferredNameClean?: string | null;
  moderation?: PlayerModerationOverride | null;
  slurRules: readonly SlurRuleLike[];
  slurAllowlist?: readonly string[];
}): ResolvedPublicPlayerName {
  const rawClean = (params.cleanName ?? stripWarforkColors(params.rawName)).trim();
  const cleanName =
    rawClean.length > 0 ? rawClean : resolveCleanPlayerName(params.rawName);
  const allowlist = params.slurAllowlist ?? [];

  if (params.moderation?.obscureName) {
    const customRaw = params.moderation.displayNameOverride?.trim() ?? "";
    if (customRaw.length > 0) {
      const customClean = stripWarforkColors(customRaw).trim();
      if (
        customClean.length > 0 &&
        !containsSlur(customRaw, params.slurRules, allowlist) &&
        (customClean === customRaw ||
          !containsSlur(customClean, params.slurRules, allowlist))
      ) {
        return {
          nameRaw: customRaw,
          nameClean: customClean,
          isObscured: true,
          isSlurRedacted: false,
        };
      }
      return {
        nameRaw: REDACTED_NAME,
        nameClean: REDACTED_NAME,
        isObscured: true,
        isSlurRedacted: true,
      };
    }
    return {
      nameRaw: REDACTED_NAME,
      nameClean: REDACTED_NAME,
      isObscured: true,
      isSlurRedacted: false,
    };
  }

  const preferredRaw = params.preferredNameRaw?.trim() ?? "";
  if (preferredRaw.length > 0) {
    const preferredClean = (
      params.preferredNameClean ?? stripWarforkColors(preferredRaw)
    ).trim();
    if (
      preferredClean.length > 0 &&
      !containsSlur(preferredRaw, params.slurRules, allowlist) &&
      (preferredClean === preferredRaw ||
        !containsSlur(preferredClean, params.slurRules, allowlist))
    ) {
      return {
        nameRaw: preferredRaw,
        nameClean: preferredClean,
        isObscured: false,
        isSlurRedacted: false,
      };
    }
  }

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
