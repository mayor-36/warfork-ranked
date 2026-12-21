import { describe, expect, it } from "vitest";
import {
  containsSlur,
  containsSubstringStretched,
  matchesTokenStretched,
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
const SLUR_A = b64("bmlnZ2Vy");
const SLUR_B = b64("ZmFnZ290");
const SLUR_C = b64("ZmFn");
const SLUR_D = b64("cmV0YXJk");
const SLUR_E = "kys";
const SLUR_F = "kill yourself";

const SAMPLE_RULES: SlurRuleLike[] = [
  { id: 1, normalizedTerm: normalizeSlurTerm(SLUR_A, "substring"), matchMode: "substring" },
  { id: 2, normalizedTerm: normalizeSlurTerm(SLUR_B, "substring"), matchMode: "substring" },
  { id: 3, normalizedTerm: normalizeSlurTerm(SLUR_C, "word"), matchMode: "word" },
  { id: 4, normalizedTerm: normalizeSlurTerm(SLUR_D, "substring"), matchMode: "substring" },
  { id: 5, normalizedTerm: normalizeSlurTerm(SLUR_E, "word"), matchMode: "word" },
  { id: 6, normalizedTerm: normalizeSlurTerm(SLUR_F, "substring"), matchMode: "substring" },
  { id: 7, normalizedTerm: normalizeSlurTerm("go die", "word"), matchMode: "word" },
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

  it("allows Scunthorpe safe words, allowlist terms, countries, and ordinary profanity", () => {
    const cleanSamples = [
      "Nigeria",
      "Niger",
      "snigger",
      "They sniggers quietly",
      "flame retardant suit",
      "niggardly",
      "skys are blue",
      "goodie bag",
      "Diego",
      "damn shit fuck crap hell",
      "^1ESCAPE^7 twinks",
      "gg wp!",
    ];

    for (const sample of cleanSamples) {
      const res = matchSlurText(sample, SAMPLE_RULES, SAMPLE_ALLOWLIST);
      expect(res.matched, `expected "${sample}" to be clean`).toBe(false);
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
});
