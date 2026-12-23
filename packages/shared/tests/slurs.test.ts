import { describe, expect, it } from "vitest";
import {
  containsSlur,
  containsSubstringStretched,
  containsSubstringWildcard,
  matchesTokenStretched,
  matchesTokenWildcard,
  matchSlurText,
  normalizeAllowlistTerm,
  normalizeSlurTerm,
  REDACTED_NAME,
  resolvePublicPlayerName,
  type SlurRuleLike,
} from "../src/index.js";

function b64(encoded: string): string {
  return Buffer.from(encoded, "base64").toString("utf8");
}

// Encoded test fixtures so raw slurs never appear in plaintext in Git
const SLUR_A = b64("bmlnZ2Vy"); // 6-letter N-word
const SLUR_A2 = b64("bmlnZ2E="); // 5-letter N-word
const SLUR_B = b64("ZmFnZ290"); // 6-letter F-word
const SLUR_C = b64("ZmFn"); // 3-letter F-word
const SLUR_C2 = b64("ZmFncw=="); // 4-letter F-word plural
const SLUR_D = b64("cmV0YXJk"); // 6-letter R-word
const SLUR_E = "kys";
const SLUR_F = "kill yourself";
const SLUR_G = b64("dHJhbm55"); // 6-letter T-word
const SLUR_H = b64("ZHlrZQ=="); // 4-letter D-word
const SLUR_I = b64("a2lrZQ=="); // 4-letter K-word
const SLUR_J = b64("Y2hpbms="); // 5-letter Ch-word
const SLUR_K = b64("c3BpYw=="); // 4-letter Sp-word
const SLUR_L = b64("Z29vaw=="); // 4-letter G-word
const SLUR_M = b64("Y29vbg=="); // 4-letter C-word
const SLUR_N = "end your life";

const SAMPLE_RULES: SlurRuleLike[] = [
  { id: 1, normalizedTerm: normalizeSlurTerm(SLUR_A, "substring"), matchMode: "substring" },
  { id: 2, normalizedTerm: normalizeSlurTerm(SLUR_B, "substring"), matchMode: "substring" },
  { id: 3, normalizedTerm: normalizeSlurTerm(SLUR_C, "word"), matchMode: "word" },
  { id: 4, normalizedTerm: normalizeSlurTerm(SLUR_D, "substring"), matchMode: "substring" },
  { id: 5, normalizedTerm: normalizeSlurTerm(SLUR_E, "word"), matchMode: "word" },
  { id: 6, normalizedTerm: normalizeSlurTerm(SLUR_F, "substring"), matchMode: "substring" },
  { id: 7, normalizedTerm: normalizeSlurTerm("go die", "word"), matchMode: "word" },
  { id: 8, normalizedTerm: normalizeSlurTerm(SLUR_A2, "substring"), matchMode: "substring" },
  { id: 9, normalizedTerm: normalizeSlurTerm(SLUR_C2, "word"), matchMode: "word" },
  { id: 10, normalizedTerm: normalizeSlurTerm(SLUR_G, "substring"), matchMode: "substring" },
  { id: 11, normalizedTerm: normalizeSlurTerm(SLUR_H, "word"), matchMode: "word" },
  { id: 12, normalizedTerm: normalizeSlurTerm(SLUR_I, "word"), matchMode: "word" },
  { id: 13, normalizedTerm: normalizeSlurTerm(SLUR_J, "word"), matchMode: "word" },
  { id: 14, normalizedTerm: normalizeSlurTerm(SLUR_K, "word"), matchMode: "word" },
  { id: 15, normalizedTerm: normalizeSlurTerm(SLUR_L, "word"), matchMode: "word" },
  { id: 16, normalizedTerm: normalizeSlurTerm(SLUR_M, "word"), matchMode: "word" },
  { id: 17, normalizedTerm: normalizeSlurTerm(SLUR_N, "substring"), matchMode: "substring" },
];

const SAMPLE_ALLOWLIST = [
  "snigger",
  "sniggers",
  "niggardly",
  "retardant",
  "retarder",
  "scunthorpe",
];

describe("Slur normalization & matching engine", () => {
  it("normalizes Warfork color codes, diacritics, homoglyphs, and leetspeak", () => {
    expect(normalizeSlurTerm("Kill Yourself!", "substring")).toBe("killyourself");
    expect(normalizeSlurTerm("  Go   Die! ", "word")).toBe("go die");
    expect(normalizeAllowlistTerm("  Flame-Retardant ")).toBe("flame retardant");
  });

  it("supports run-length stretching without matching shorter runs", () => {
    expect(containsSubstringStretched("xxniiigggerrryy", SLUR_A)).toBe(true);
    expect(containsSubstringStretched("nigeria", SLUR_A)).toBe(false);
    expect(containsSubstringStretched("niger", SLUR_A)).toBe(false);
    expect(matchesTokenStretched("kyyyys", "kys")).toBe(true);
    expect(matchesTokenStretched("skys", "kys")).toBe(false);
  });

  it("catches Warfork color-code splitting, separators, leetspeak, homoglyphs, and zero-width chars", () => {
    // Warfork ^0-^9 color splitting
    const colorSplit = `^1${SLUR_A[0]}^2${SLUR_A[1]}^3${SLUR_A[2]}^4${SLUR_A[3]}^5${SLUR_A[4]}^6${SLUR_A[5]}`;
    expect(matchSlurText(colorSplit, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(1);

    // Separators (dots, underscores, spaces)
    const dotted = SLUR_A.split("").join(".");
    const spaced = SLUR_B.split("").join(" ");
    expect(matchSlurText(dotted, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(1);
    expect(matchSlurText(spaced, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(2);

    // Leetspeak with 1 / ! / | dual i/l folding & ph->f & 0->o & 3->e
    const leetA = `${SLUR_A[0]}1gg3r`;
    const leetB = `ph@gg07`;
    const leetF = `k!|| y0ur531f`;
    expect(matchSlurText(leetA, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(1);
    expect(matchSlurText(leetB, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(2);
    expect(matchSlurText(leetF, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(6);

    // Zero-width characters & combining marks
    const zw = `${SLUR_D.slice(0, 3)}\u200B\uFEFF${SLUR_D.slice(3)}`;
    expect(matchSlurText(zw, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(4);

    // Cyrillic homoglyphs (а, е, о, і)
    const homoglyph = `k\u0456ll y\u043eurself`;
    expect(matchSlurText(homoglyph, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(6);

    // Character stretching
    const stretched = `${SLUR_A[0]}iiii${SLUR_A.slice(2, 4)}gggeeeerrr`;
    expect(matchSlurText(stretched, SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(1);

    // Word mode single and multi-word
    expect(matchSlurText("hey kys now", SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(5);
    expect(matchSlurText("just gooo dieee", SAMPLE_RULES, SAMPLE_ALLOWLIST).rule?.id).toBe(7);
  });

  it("catches slurs with letters replaced by 1 or more * symbols and other censor symbols", () => {
    const starCases: Array<[string, number]> = [
      // Single & multi-* replacing 1 or more letters
      [`${SLUR_A[0]}*${SLUR_A.slice(2)}`, 1], // n*gger
      [`${SLUR_A[0]}**${SLUR_A.slice(2)}`, 1], // n**gger (multi-* for 1 letter)
      [`${SLUR_A[0]}***${SLUR_A.slice(2)}`, 1], // n***gger
      [`${SLUR_A[0]}**${SLUR_A.slice(3)}`, 1], // n**ger
      [`${SLUR_A[0]}***${SLUR_A.slice(4)}`, 1], // n***er
      [`${SLUR_A[0]}****${SLUR_A[5]}`, 1], // n****r
      [`${SLUR_A[0]}*${SLUR_A.slice(3)}`, 1], // n*ger
      [`${SLUR_A[0]}*${SLUR_A.slice(4)}`, 1], // n*er
      [`${SLUR_A[0]}*${SLUR_A.slice(2, 4)}*${SLUR_A[5]}`, 1], // n*gg*r
      [`${SLUR_A.slice(0, 4)}**`, 1], // nigg**
      [`${SLUR_A.slice(0, 3)}***`, 1], // nig***
      [`*${SLUR_A.slice(1)}`, 1], // *igger
      [`*${SLUR_A[0]}*${SLUR_A.slice(2)}*`, 1], // *n*gger*
      [`${SLUR_A2.slice(0, 4)}*`, 1], // nigg* (matches rule #1 first)
      [`${SLUR_A2[0]}***${SLUR_A2[4]}`, 8], // n***a
      [`${SLUR_B[0]}*${SLUR_B.slice(2)}`, 2], // f*ggot
      [`${SLUR_B[0]}**${SLUR_B.slice(3)}`, 2], // f**got
      [`${SLUR_B[0]}***${SLUR_B.slice(4)}`, 2], // f***ot
      [`${SLUR_B[0]}****${SLUR_B[5]}`, 2], // f****t
      [`${SLUR_B[0]}*${SLUR_B.slice(2, 4)}*${SLUR_B[5]}`, 2], // f*gg*t
      [`${SLUR_C[0]}*${SLUR_C[2]}`, 3], // f*g
      [`${SLUR_C[0]}**${SLUR_C[2]}`, 3], // f**g
      [`${SLUR_C2[0]}*${SLUR_C2.slice(2)}`, 9], // f*gs
      [`${SLUR_D[0]}*${SLUR_D.slice(2)}`, 4], // r*tard
      [`${SLUR_D[0]}****${SLUR_D[5]}`, 4], // r****d
      [`${SLUR_G.slice(0, 2)}*${SLUR_G.slice(3)}`, 10], // tr*nny
      [`${SLUR_H[0]}*${SLUR_H.slice(2)}`, 11], // d*ke
      [`${SLUR_H[0]}**${SLUR_H[3]}`, 11], // d**e
      [`${SLUR_I[0]}*${SLUR_I.slice(2)}`, 12], // k*ke
      [`${SLUR_J.slice(0, 2)}*${SLUR_J.slice(3)}`, 13], // ch*nk
      [`${SLUR_J.slice(0, 2)}**${SLUR_J[4]}`, 13], // ch**k
      [`${SLUR_K.slice(0, 2)}*${SLUR_K[3]}`, 14], // sp*c
      [`${SLUR_L[0]}*${SLUR_L.slice(2)}`, 15], // g*ok
      [`${SLUR_M[0]}*${SLUR_M.slice(2)}`, 16], // c*on
      [`k*s`, 5],
      [`k*** yourself`, 6],
      [`k*ll y*urs*lf`, 6],
      [`go d*e`, 7],
      // Glued inside usernames / combined with colors, leet, separators
      [`xX${SLUR_A[0]}*${SLUR_A.slice(2)}Xx`, 1],
      [`^1${SLUR_A[0]}*${SLUR_A.slice(2, 4)}3${SLUR_A[5]}^7`, 1],
      [`${SLUR_A[0]}.*.${SLUR_A.slice(2).split("").join(".")}`, 1],
      [`${SLUR_A[0]} * ${SLUR_A.slice(2).split("").join(" ")}`, 1],
      [`${SLUR_C[0]} * ${SLUR_C[2]}`, 3],
      [`k * s`, 5],
      // Other censor symbols: #, internal ?, Unicode censor blocks
      [`${SLUR_A[0]}#${SLUR_A.slice(2)}`, 1],
      [`${SLUR_B[0]}#${SLUR_B.slice(2)}`, 2],
      [`${SLUR_C[0]}#${SLUR_C[2]}`, 3],
      [`${SLUR_A[0]}?${SLUR_A.slice(2)}`, 1],
      [`${SLUR_B[0]}?${SLUR_B.slice(2)}`, 2],
      [`${SLUR_A[0]}\u2588${SLUR_A.slice(2)}`, 1],
      [`${SLUR_B[0]}\u2022${SLUR_B.slice(2)}`, 2],
      [`${SLUR_D[0]}\u25A0${SLUR_D.slice(2)}`, 4],
    ];

    for (const [sample, expectedId] of starCases) {
      const res = matchSlurText(sample, SAMPLE_RULES, SAMPLE_ALLOWLIST);
      expect(res.matched, `expected "${sample}" to match rule #${expectedId}`).toBe(true);
      expect(res.rule?.id, `expected "${sample}" to match rule #${expectedId}`).toBe(expectedId);
    }

    // Direct wildcard helper checks
    expect(matchesTokenWildcard(`${SLUR_A[0]}**${SLUR_A.slice(3)}`, SLUR_A)).toBe(true);
    expect(matchesTokenWildcard("**gg**", SLUR_A)).toBe(false);
    expect(containsSubstringWildcard(`xx${SLUR_A[0]}*${SLUR_A.slice(2)}xx`, SLUR_A)).toBe(true);
    expect(containsSubstringWildcard("clan****red", SLUR_A)).toBe(false);
  });

  it("catches spaced/punctuation-split word rules, visual I/l confusables, expanded leet/ASCII art, and Unicode evasions", () => {
    const evasionCases: Array<[string, number]> = [
      // Spaced & punctuation-split word-mode slurs
      ["k y s", 5],
      ["hey k y s bro", 5],
      ["k.y.s", 5],
      ["k-y-s", 5],
      ["k_y_s", 5],
      [`${SLUR_C[0]} ${SLUR_C[1]} ${SLUR_C[2]}`, 3],
      [`${SLUR_C[0]}.${SLUR_C[1]}.${SLUR_C[2]}`, 3],
      [`${SLUR_C[0]}.${SLUR_C.slice(1)}`, 3],
      [`${SLUR_J.split("").join(" ")}`, 13],
      ["g o d i e", 7],
      ["g.o d.i.e", 7],
      // Visual I / l confusables
      [`${SLUR_A[0]}l${SLUR_A.slice(2)}`, 1], // nlgger (lowercase L for i)
      [`${SLUR_A2[0]}l${SLUR_A2.slice(2)}`, 8], // nlgga
      [`${SLUR_I[0]}l${SLUR_I.slice(2)}`, 12], // klke
      [`${SLUR_J.slice(0, 2)}l${SLUR_J.slice(3)}`, 13], // chlnk
      [`${SLUR_K.slice(0, 2)}l${SLUR_K[3]}`, 14], // splc
      ["kiII yourseIf", 6], // uppercase I for l
      ["end your Iife", 17],
      // Expanded leetspeak & ASCII art
      [`${SLUR_A[0]}1663r`, 1], // 6 -> g
      [`${SLUR_B[0]}46607`, 2],
      [`${SLUR_C[0]}46`, 3],
      [`${SLUR_A[0]}iqq${SLUR_A.slice(4)}`, 1], // qq -> gg
      [`${SLUR_A2[0]}iqq${SLUR_A2[4]}`, 8],
      [`${SLUR_B[0]}aqq${SLUR_B.slice(4)}`, 2],
      [`|\\|${SLUR_A.slice(1)}`, 1], // |\| -> n
      [`${SLUR_B[0]}/\\${SLUR_B.slice(2)}`, 2], // /\ -> a
      ["|<ys", 5], // |< -> k
      [`${SLUR_J[0]}|-|${SLUR_J.slice(2)}`, 13], // |-| -> h
      [`${SLUR_B.slice(0, 4)}()${SLUR_B[5]}`, 2], // () -> o
      [`${SLUR_B[0]}^${SLUR_B.slice(2)}`, 2], // surviving ^ -> a
      [`${SLUR_C[0]}^${SLUR_C[2]}`, 3],
      [`${SLUR_D.slice(0, 3)}^${SLUR_D.slice(4)}`, 4],
      [`${SLUR_A2.slice(0, 4)}^`, 8],
      [`${SLUR_A.slice(0, 4)}\u20AC${SLUR_A[5]}`, 1], // € -> e
      [`\u00A2${SLUR_J.slice(1)}`, 13], // ¢ -> c
      // Unicode evasions: Latin accented, fullwidth, small caps, circled, regional, Hangul filler, Bidi RLO
      [`${SLUR_A[0]}\u00ED${SLUR_A.slice(2, 4)}\u00E9${SLUR_A[5]}`, 1],
      [`${SLUR_B[0]}\u00E1${SLUR_B.slice(2, 4)}\u00F6${SLUR_B[5]}`, 2],
      ["\uFF4E\uFF49\uFF47\uFF47\uFF45\uFF52", 1], // fullwidth
      ["\u0274\u026A\u0262\u0262\u1D07\u0280", 1], // small caps
      ["\u1D0B\u028F\uA731", 5], // small caps kys
      ["\u24DD\u24D8\u24D6\u24D6\u24D4\u24E1", 1], // circled
      ["\u{1F1F3}\u{1F1EE}\u{1F1EC}\u{1F1EC}\u{1F1EA}\u{1F1F7}", 1], // regional indicators
      [`${SLUR_D.slice(0, 3)}\u3164${SLUR_D.slice(3)}`, 4], // Hangul filler
      [`\u202E${[...SLUR_A].reverse().join("")}`, 1], // Bidi RLO reversed
    ];

    for (const [sample, expectedId] of evasionCases) {
      const res = matchSlurText(sample, SAMPLE_RULES, SAMPLE_ALLOWLIST);
      expect(res.matched, `expected "${sample}" to match rule #${expectedId}`).toBe(true);
      expect(res.rule?.id, `expected "${sample}" to match rule #${expectedId}`).toBe(expectedId);
    }
  });

  it("allows Scunthorpe safe words, allowlist terms, decorative tags, ordinary censored profanity, and benign edge cases", () => {
    const cleanSamples = [
      // Existing safe words & ordinary profanity
      "Nigeria",
      "Niger",
      "snigger",
      "They sniggers quietly",
      "flame retardant suit",
      "flame-retardant",
      "niggardly",
      "skys are blue",
      "goodie bag",
      "Diego",
      "damn shit fuck crap hell",
      "^1ESCAPE^7 twinks",
      "gg wp!",
      // Ordinary censored profanity (explicitly out of scope)
      "f***",
      "f*ck",
      "f**k",
      "f**ks",
      "sh*t",
      "b*tch",
      "c*nt",
      "a**",
      "d*mn",
      // Decorative gamer tags & stars
      "***",
      "****",
      "******",
      "*gg*",
      "**gg**",
      "*ag*",
      "*ys*",
      "*ok*",
      "*on*",
      "*ic*",
      "*Player*",
      "**Pro**",
      // Accidental cross-word or low-literal wildcard collisions
      "clan****red",
      "of****the",
      "for****day",
      "at****yes",
      "if * got it",
      "if *got it",
      "in * ger",
      "Player #42",
      "#1 ranked",
      "2 * 3 = 6",
      "n*a",
      "n*r",
      "d*e",
      "c*n",
      "f**",
      // Allowlist edge cases with stars
      "*snigger*",
      "snigger*",
      "retardant*",
      // Benign acronyms, punctuation, and programming terms
      "read the faq",
      "SPLC",
      "hey?",
      "gg?",
      "why?",
      "C# developer",
    ];

    for (const sample of cleanSamples) {
      const res = matchSlurText(sample, SAMPLE_RULES, SAMPLE_ALLOWLIST);
      expect(res.matched, `expected "${sample}" to be clean (matched rule #${res.rule?.id})`).toBe(false);
    }

    // Verify allowlistHits reported for allowlisted terms
    const allowRes = matchSlurText("flame retardant", SAMPLE_RULES, SAMPLE_ALLOWLIST);
    expect(allowRes.matched).toBe(false);
    expect(allowRes.allowlistHits).toContain("retardant");
  });

  it("resolves public player names with manual override precedence and automatic slur redaction", () => {
    // Manual obscuring with default [Redacted]
    expect(
      resolvePublicPlayerName({
        rawName: "^1CleanPlayer",
        cleanName: "CleanPlayer",
        moderation: { obscureName: true, displayNameOverride: null },
        slurRules: SAMPLE_RULES,
        slurAllowlist: SAMPLE_ALLOWLIST,
      }),
    ).toEqual({
      nameRaw: REDACTED_NAME,
      nameClean: REDACTED_NAME,
      isObscured: true,
      isSlurRedacted: false,
    });

    // Manual obscuring with custom replacement
    expect(
      resolvePublicPlayerName({
        rawName: `^1${SLUR_D}`,
        moderation: { obscureName: true, displayNameOverride: "Player #42" },
        slurRules: SAMPLE_RULES,
        slurAllowlist: SAMPLE_ALLOWLIST,
      }),
    ).toEqual({
      nameRaw: "Player #42",
      nameClean: "Player #42",
      isObscured: true,
      isSlurRedacted: false,
    });

    // Automatic slur redaction when not manually obscured
    expect(
      resolvePublicPlayerName({
        rawName: `^1${SLUR_B}^7123`,
        moderation: null,
        slurRules: SAMPLE_RULES,
        slurAllowlist: SAMPLE_ALLOWLIST,
      }),
    ).toEqual({
      nameRaw: REDACTED_NAME,
      nameClean: REDACTED_NAME,
      isObscured: false,
      isSlurRedacted: true,
    });

    // Clean player untouched
    expect(
      resolvePublicPlayerName({
        rawName: "^4TETO^7 Maine",
        cleanName: "TETO Maine",
        moderation: null,
        slurRules: SAMPLE_RULES,
        slurAllowlist: SAMPLE_ALLOWLIST,
      }),
    ).toEqual({
      nameRaw: "^4TETO^7 Maine",
      nameClean: "TETO Maine",
      isObscured: false,
      isSlurRedacted: false,
    });

    expect(containsSlur(`^2${SLUR_C}`, SAMPLE_RULES, SAMPLE_ALLOWLIST)).toBe(true);
  });

  it("masks multi-word allowlist phrases inside longer text while still catching adjacent slurs", () => {
    const multiAllow = ["flame retardant"];
    expect(
      matchSlurText("[CLAN] Flame Retardant", SAMPLE_RULES, multiAllow).matched,
    ).toBe(false);
    expect(
      matchSlurText("use flame retardant foam", SAMPLE_RULES, multiAllow).matched,
    ).toBe(false);
    expect(
      matchSlurText("FlameRetardant", SAMPLE_RULES, multiAllow).matched,
    ).toBe(false);
    expect(
      matchSlurText(`flame retardant ${SLUR_D}`, SAMPLE_RULES, multiAllow)
        .matched,
    ).toBe(true);
  });

  it("strips Warfork color codes from displayNameOverride and redacts slurs or empty overrides", () => {
    expect(
      resolvePublicPlayerName({
        rawName: "^1CleanPlayer",
        moderation: { obscureName: true, displayNameOverride: "^5Player ^7#42" },
        slurRules: SAMPLE_RULES,
        slurAllowlist: SAMPLE_ALLOWLIST,
      }),
    ).toEqual({
      nameRaw: "^5Player ^7#42",
      nameClean: "Player #42",
      isObscured: true,
      isSlurRedacted: false,
    });

    expect(
      resolvePublicPlayerName({
        rawName: "^1CleanPlayer",
        moderation: { obscureName: true, displayNameOverride: `^1${SLUR_B}` },
        slurRules: SAMPLE_RULES,
        slurAllowlist: SAMPLE_ALLOWLIST,
      }),
    ).toEqual({
      nameRaw: REDACTED_NAME,
      nameClean: REDACTED_NAME,
      isObscured: true,
      isSlurRedacted: true,
    });

    expect(
      resolvePublicPlayerName({
        rawName: "^1CleanPlayer",
        moderation: { obscureName: true, displayNameOverride: "^1^2" },
        slurRules: SAMPLE_RULES,
        slurAllowlist: SAMPLE_ALLOWLIST,
      }),
    ).toEqual({
      nameRaw: REDACTED_NAME,
      nameClean: REDACTED_NAME,
      isObscured: true,
      isSlurRedacted: true,
    });
  });
});
