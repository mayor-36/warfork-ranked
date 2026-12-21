import type { APIRoute } from "astro";
import { eq } from "drizzle-orm";
import { slurAllowlist, slurRules } from "@warfork-ranked/db";
import {
  matchSlurText,
  type SlurMatchMode,
  type SlurRuleLike,
} from "@warfork-ranked/shared";
import { requireAdminAuth } from "../../../lib/admin/session.js";

export const GET: APIRoute = async (context) => {
  const auth = await requireAdminAuth(context, "admin:read");
  if (!auth.ok) {
    return new Response(JSON.stringify({ error: auth.reason }), {
      status: auth.status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store, private",
      },
    });
  }

  const text = (context.url.searchParams.get("text") ?? "").slice(0, 512);
  const [ruleRows, allowRows] = await Promise.all([
    auth.db
      .select({
        id: slurRules.id,
        term: slurRules.term,
        normalizedTerm: slurRules.normalizedTerm,
        category: slurRules.category,
        matchMode: slurRules.matchMode,
      })
      .from(slurRules)
      .where(eq(slurRules.isActive, true)),
    auth.db
      .select({ normalizedTerm: slurAllowlist.normalizedTerm })
      .from(slurAllowlist),
  ]);

  const ruleById = new Map(ruleRows.map((r) => [r.id, r]));
  const matcherRules: SlurRuleLike[] = ruleRows.map((r) => ({
    id: r.id,
    normalizedTerm: r.normalizedTerm,
    matchMode: r.matchMode === "word" ? ("word" as SlurMatchMode) : "substring",
  }));

  const result = matchSlurText(
    text,
    matcherRules,
    allowRows.map((a) => a.normalizedTerm),
  );
  const matchedFull = result.rule ? ruleById.get(result.rule.id) : null;

  return new Response(
    JSON.stringify({
      matched: result.matched,
      normalizedTextI: result.normalizedTextI,
      normalizedTextL: result.normalizedTextL,
      allowlistHits: result.allowlistHits,
      matchedRule: matchedFull
        ? {
            id: matchedFull.id,
            term: matchedFull.term,
            normalizedTerm: matchedFull.normalizedTerm,
            category: matchedFull.category,
            matchMode: matchedFull.matchMode,
          }
        : null,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store, private",
      },
    },
  );
};
