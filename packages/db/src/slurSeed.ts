import {
  normalizeAllowlistTerm,
  normalizeSlurTerm,
  type SlurCategory,
  type SlurMatchMode,
} from "@warfork-ranked/shared";

export interface SlurRuleSeedEntry {
  term: string;
  normalizedTerm: string;
  category: SlurCategory;
  matchMode: SlurMatchMode;
}

export interface SlurAllowlistSeedEntry {
  term: string;
  normalizedTerm: string;
  note: string;
}

interface RawSeedRule {
  t: string;
  c: SlurCategory;
  m: SlurMatchMode;
}

interface RawSeedAllow {
  t: string;
  n: string;
}

/**
 * Default prepopulated slur rules (hate_speech, ableist, self_harm; ordinary
 * profanity intentionally omitted), stored base64-encoded so raw slurs do not
 * appear in plaintext in the public repository.
 */
const DEFAULT_SLUR_RULE_ENTRIES_B64: readonly string[] = [
  "eyJ0IjoibmlnZ2VyIiwiYyI6ImhhdGVfc3BlZWNoIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0IjoibmlnZ2EiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0IjoibmlnZ2VycyIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJzdWJzdHJpbmcifQ==",
  "eyJ0IjoiZmFnZ290IiwiYyI6ImhhdGVfc3BlZWNoIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0IjoiZmFnIiwiYyI6ImhhdGVfc3BlZWNoIiwibSI6IndvcmQifQ==",
  "eyJ0IjoiZmFncyIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0IjoiZHlrZSIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0IjoidHJhbm55IiwiYyI6ImhhdGVfc3BlZWNoIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0IjoidHJhbm5pZXMiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0Ijoia2lrZSIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0Ijoia2lrZXMiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0IjoiY2hpbmsiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
  "eyJ0IjoiY2hpbmtzIiwiYyI6ImhhdGVfc3BlZWNoIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0Ijoic3BpYyIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0Ijoic3BpY3MiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
  "eyJ0Ijoid2V0YmFjayIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJzdWJzdHJpbmcifQ==",
  "eyJ0IjoiZ29vayIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0IjoiZ29va3MiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
  "eyJ0IjoiY29vbiIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0IjoiY29vbnMiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
  "eyJ0IjoicmFnaGVhZCIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJzdWJzdHJpbmcifQ==",
  "eyJ0IjoidG93ZWxoZWFkIiwiYyI6ImhhdGVfc3BlZWNoIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0Ijoic2FuZG5pZ2dlciIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJzdWJzdHJpbmcifQ==",
  "eyJ0IjoicmV0YXJkIiwiYyI6ImFibGVpc3QiLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0IjoicmV0YXJkZWQiLCJjIjoiYWJsZWlzdCIsIm0iOiJzdWJzdHJpbmcifQ==",
  "eyJ0Ijoia3lzIiwiYyI6InNlbGZfaGFybSIsIm0iOiJ3b3JkIn0=",
  "eyJ0Ijoia2lsbCB5b3Vyc2VsZiIsImMiOiJzZWxmX2hhcm0iLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0IjoiaGFuZyB5b3Vyc2VsZiIsImMiOiJzZWxmX2hhcm0iLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0IjoibmVjayB5b3Vyc2VsZiIsImMiOiJzZWxmX2hhcm0iLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0IjoiZW5kIHlvdXIgbGlmZSIsImMiOiJzZWxmX2hhcm0iLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0IjoiZ28gZGllIiwiYyI6InNlbGZfaGFybSIsIm0iOiJ3b3JkIn0=",
  "eyJ0Ijoia2lsbCB1cnNlbGYiLCJjIjoic2VsZl9oYXJtIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0IjoiaGFuZyB1cnNlbGYiLCJjIjoic2VsZl9oYXJtIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0IjoibmVjayB1cnNlbGYiLCJjIjoic2VsZl9oYXJtIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0IjoiZW5kIHVyIGxpZmUiLCJjIjoic2VsZl9oYXJtIiwibSI6InN1YnN0cmluZyJ9",
  "eyJ0IjoiZmFnb3QiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
  "eyJ0IjoiZmFnb3RzIiwiYyI6ImhhdGVfc3BlZWNoIiwibSI6IndvcmQifQ==",
  "eyJ0IjoiZmFneiIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0IjoiZmdndCIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0IjoiZmdndHMiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
  "eyJ0IjoibmdnciIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0IjoibmdncnMiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
  "eyJ0IjoibmdnYSIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0IjoibmlneiIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0Ijoia25lZWdyb3ciLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoic3Vic3RyaW5nIn0=",
  "eyJ0IjoicnRyZCIsImMiOiJhYmxlaXN0IiwibSI6IndvcmQifQ==",
  "eyJ0IjoicnRyZHMiLCJjIjoiYWJsZWlzdCIsIm0iOiJ3b3JkIn0=",
  "eyJ0Ijoia3lrZSIsImMiOiJoYXRlX3NwZWVjaCIsIm0iOiJ3b3JkIn0=",
  "eyJ0Ijoia3lrZXMiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
  "eyJ0IjoidHJhbnkiLCJjIjoiaGF0ZV9zcGVlY2giLCJtIjoid29yZCJ9",
];

/**
 * Default safe-word allowlist exceptions to prevent Scunthorpe false positives.
 */
const DEFAULT_SLUR_ALLOWLIST_B64 = Buffer.from(
  JSON.stringify([
    { t: "snigger", n: "Common English verb (false-positive prevention)" },
    { t: "sniggers", n: "Common English verb (false-positive prevention)" },
    { t: "sniggering", n: "Common English verb (false-positive prevention)" },
    { t: "sniggered", n: "Common English verb (false-positive prevention)" },
    { t: "niggard", n: "Unrelated archaic English word (false-positive prevention)" },
    { t: "niggardly", n: "Unrelated archaic English word (false-positive prevention)" },
    { t: "niggardliness", n: "Unrelated archaic English word (false-positive prevention)" },
    { t: "chigger", n: "Insect name (false-positive prevention)" },
    { t: "chiggers", n: "Insect name (false-positive prevention)" },
    { t: "retardant", n: "Technical/chemistry term (false-positive prevention)" },
    { t: "retardants", n: "Technical/chemistry term (false-positive prevention)" },
    { t: "retarder", n: "Technical/mechanical term (false-positive prevention)" },
    { t: "retarders", n: "Technical/mechanical term (false-positive prevention)" },
    { t: "raccoon", n: "Animal name (false-positive prevention)" },
    { t: "cocoon", n: "Common English noun (false-positive prevention)" },
    { t: "tycoon", n: "Common English noun (false-positive prevention)" },
    { t: "scunthorpe", n: "Place name (false-positive prevention)" },
    { t: "fagotto", n: "Musical instrument / bassoon (false-positive prevention)" },
  ] satisfies RawSeedAllow[]),
  "utf8",
).toString("base64");

function decodeBase64Json<T>(chunksB64: string): T {
  const json = Buffer.from(chunksB64, "base64").toString("utf8");
  return JSON.parse(json) as T;
}

export function decodeDefaultSlurRules(): SlurRuleSeedEntry[] {
  const raw = DEFAULT_SLUR_RULE_ENTRIES_B64.map((entryB64) =>
    decodeBase64Json<RawSeedRule>(entryB64),
  );
  const seen = new Set<string>();
  const out: SlurRuleSeedEntry[] = [];

  for (const item of raw) {
    const normalizedTerm = normalizeSlurTerm(item.t, item.m);
    if (!normalizedTerm) {
      continue;
    }
    const key = `${normalizedTerm}:${item.m}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      term: item.t,
      normalizedTerm,
      category: item.c,
      matchMode: item.m,
    });
  }

  return out;
}

export function decodeDefaultSlurAllowlist(): SlurAllowlistSeedEntry[] {
  const raw = decodeBase64Json<RawSeedAllow[]>(DEFAULT_SLUR_ALLOWLIST_B64);
  const seen = new Set<string>();
  const out: SlurAllowlistSeedEntry[] = [];

  for (const item of raw) {
    const normalizedTerm = normalizeAllowlistTerm(item.t);
    if (!normalizedTerm || seen.has(normalizedTerm)) {
      continue;
    }
    seen.add(normalizedTerm);
    out.push({
      term: item.t,
      normalizedTerm,
      note: item.n,
    });
  }

  return out;
}
