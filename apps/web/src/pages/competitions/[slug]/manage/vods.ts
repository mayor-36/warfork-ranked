import type { APIRoute } from "astro";
import { desc, eq } from "drizzle-orm";
import { cupMatches, cupVods } from "@warfork-ranked/db";
import {
  authorizeCompetitionManage,
  runAsCompetitionManager,
} from "../../../../lib/competitions/manageAuth.js";
import { buildR2PublicUrl } from "../../../../lib/env.js";

function jsonNoStore(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, private",
    },
  });
}

export const GET: APIRoute = async (context) => {
  const auth = await authorizeCompetitionManage(context);
  if (!auth.ok) {
    return jsonNoStore({ ok: false, error: auth.reason }, auth.status);
  }

  const data = await runAsCompetitionManager(auth.access, async (tx) => {
    const [matchRows, vodRows] = await Promise.all([
      tx
        .select({
          id: cupMatches.id,
          matchKey: cupMatches.matchKey,
          stageLabel: cupMatches.stageLabel,
        })
        .from(cupMatches)
        .where(eq(cupMatches.competitionId, auth.competition.id)),
      tx
        .select({
          id: cupVods.id,
          cupMatchId: cupVods.cupMatchId,
          status: cupVods.status,
          progressPct: cupVods.progressPct,
          stageText: cupVods.stageText,
          errorText: cupVods.errorText,
          r2Key: cupVods.r2Key,
          fileSizeBytes: cupVods.fileSizeBytes,
          durationSec: cupVods.durationSec,
          chaptersJson: cupVods.chaptersJson,
          expiresAt: cupVods.expiresAt,
          completedAt: cupVods.completedAt,
        })
        .from(cupVods)
        .where(eq(cupVods.competitionId, auth.competition.id))
        .orderBy(desc(cupVods.createdAt), desc(cupVods.id)),
    ]);

    const matchById = new Map(matchRows.map((m) => [m.id, m]));
    const nowMs = Date.now();
    return vodRows.map((v) => {
      const parent = matchById.get(v.cupMatchId);
      const isExpired = v.expiresAt !== null && v.expiresAt.getTime() <= nowMs;
      const status = v.status === "ready" && isExpired ? "expired" : v.status;
      const chapters = Array.isArray(v.chaptersJson) ? v.chaptersJson : [];
      return {
        id: v.id,
        cupMatchId: v.cupMatchId,
        matchKey: parent?.matchKey ?? `#${v.cupMatchId}`,
        stageLabel: parent?.stageLabel ?? "",
        status,
        progressPct: v.progressPct,
        stageText: v.stageText,
        errorText: v.errorText,
        downloadUrl: status === "ready" ? buildR2PublicUrl(v.r2Key, auth.access.env) : null,
        fileSizeBytes: v.fileSizeBytes,
        durationSec: v.durationSec,
        chaptersText: chapters
          .filter(
            (c) =>
              typeof c?.timestamp === "string" &&
              typeof c?.title === "string" &&
              c.timestamp.trim().length > 0,
          )
          .map((c) => `${c.timestamp.trim()} ${c.title.trim()}`)
          .join("\n"),
        expiresAt: v.expiresAt?.toISOString() ?? null,
        completedAt: v.completedAt?.toISOString() ?? null,
      };
    });
  });

  return jsonNoStore({ ok: true, vods: data }, 200);
};
