import type { APIRoute } from "astro";
import { competitionSlugSchema } from "@warfork-ranked/shared";
import { getDb } from "../../../../lib/db.js";
import { getWebEnv } from "../../../../lib/env.js";
import { errorResponse, jsonResponse } from "../../../../lib/http.js";
import {
  getPublicCompetitionDetail,
  type PublicCompetitionDetail,
  type PublicPlayerIdentity,
} from "../../../../lib/queries/competitions.js";

function sanitizeIdentityForApi(
  identity: PublicPlayerIdentity | null,
  hiddenSteamIds: Set<string>,
): (Omit<PublicPlayerIdentity, "steamId"> & { steamId: string | null }) | null {
  if (!identity) return null;
  if (identity.profileHidden) {
    hiddenSteamIds.add(identity.steamId);
    return { ...identity, steamId: null };
  }
  return identity;
}

function sanitizeGameForApi(
  g: PublicCompetitionDetail["matchHistory"][number],
  hiddenSteamIds: Set<string>,
  siteOrigin: string,
) {
  return {
    ...g,
    player1: sanitizeIdentityForApi(g.player1, hiddenSteamIds),
    player2: sanitizeIdentityForApi(g.player2, hiddenSteamIds),
    winner: sanitizeIdentityForApi(g.winner, hiddenSteamIds),
    demoUrl:
      g.demoUrl && g.demoUrl.startsWith("/")
        ? `${siteOrigin}${g.demoUrl}`
        : g.demoUrl,
  };
}

function sanitizeCompetitionDetailForApi(
  detail: PublicCompetitionDetail,
  siteOrigin: string,
) {
  const hiddenSteamIds = new Set<string>();
  const sanitizeId = (id: PublicPlayerIdentity | null) =>
    sanitizeIdentityForApi(id, hiddenSteamIds);

  const competition = {
    ...detail.competition,
    winner: sanitizeId(detail.competition.winner),
    runnerUp: sanitizeId(detail.competition.runnerUp),
    thirdPlace: sanitizeId(detail.competition.thirdPlace),
  };

  const registrations = detail.registrations.map((r) => ({
    ...r,
    player: sanitizeId(r.player)!,
  }));

  const matches = detail.matches.map((m) => {
    const player1 = sanitizeId(m.player1);
    const player2 = sanitizeId(m.player2);
    return {
      ...m,
      player1,
      player2,
      winnerSteamId:
        m.winnerSteamId && hiddenSteamIds.has(m.winnerSteamId)
          ? null
          : m.winnerSteamId,
      loserSteamId:
        m.loserSteamId && hiddenSteamIds.has(m.loserSteamId)
          ? null
          : m.loserSteamId,
      veto: m.veto
        ? {
            ...m.veto,
            coinTossWinner: sanitizeId(m.veto.coinTossWinner),
            firstActor: sanitizeId(m.veto.firstActor),
            secondActor: sanitizeId(m.veto.secondActor),
            steps: m.veto.steps.map((s) => ({
              ...s,
              actorPlayer: sanitizeId(s.actorPlayer),
            })),
          }
        : null,
      games: m.games.map((g) => sanitizeGameForApi(g, hiddenSteamIds, siteOrigin)),
      vods: m.vods.map((v) => ({
        ...v,
        povSteamId:
          v.povSteamId && hiddenSteamIds.has(v.povSteamId) ? null : v.povSteamId,
      })),
    };
  });

  const matchHistory = detail.matchHistory.map((g) =>
    sanitizeGameForApi(g, hiddenSteamIds, siteOrigin),
  );

  const ceremonialDm = detail.ceremonialDm
    ? {
        ...detail.ceremonialDm,
        demoUrl:
          detail.ceremonialDm.demoUrl &&
          detail.ceremonialDm.demoUrl.startsWith("/")
            ? `${siteOrigin}${detail.ceremonialDm.demoUrl}`
            : detail.ceremonialDm.demoUrl,
        results: detail.ceremonialDm.results.map((r) => ({
          ...r,
          player: sanitizeId(r.player)!,
        })),
      }
    : null;

  return {
    ...detail,
    competition,
    ceremonialDm,
    registrations,
    matches,
    matchHistory,
  };
}

export const GET: APIRoute = async ({ params }) => {
  const rawSlug = (params.slug ?? "").trim().toLowerCase();
  const parsedSlug = competitionSlugSchema.safeParse(rawSlug);
  if (!parsedSlug.success) {
    return errorResponse("NOT_FOUND", "Competition not found.", 404);
  }

  try {
    const detail = await getPublicCompetitionDetail(getDb(), parsedSlug.data);
    if (!detail) {
      return errorResponse("NOT_FOUND", "Competition not found.", 404);
    }

    const siteOrigin = new URL(getWebEnv().publicSiteUrl).origin;
    return jsonResponse(sanitizeCompetitionDetailForApi(detail, siteOrigin), 200, {
      cacheControl: "public, max-age=5, stale-while-revalidate=10",
    });
  } catch (err) {
    console.error(
      `[api/v1/competitions/${parsedSlug.data}] Failed to query competition:`,
      err,
    );
    return errorResponse(
      "INTERNAL_ERROR",
      "Failed to fetch competition details.",
      500,
    );
  }
};
