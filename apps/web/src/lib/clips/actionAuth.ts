import type { APIContext } from "astro";
import { and, eq } from "drizzle-orm";
import { hasPermission } from "@warfork-ranked/shared";
import { clipRenderPresets, type Database } from "@warfork-ranked/db";
import { redirectWithStatus } from "../admin/pageHelpers.js";
import { resolveAdminSession } from "../admin/session.js";
import { getAdminDb, getDb, getPlayerDb } from "../db.js";
import { getWebEnv, type WebEnv } from "../env.js";
import {
  resolvePlayerSession,
  verifyPlayerCsrfToken,
  type AuthenticatedPlayerSession,
} from "../playerSession.js";
import {
  getClipDetail,
  isClipPubliclyVisible,
  type ClipDetail,
} from "../queries/clips.js";
import type { ClipViewer } from "./permissions.js";

export interface PlayerClipContext {
  player: AuthenticatedPlayerSession;
  viewer: ClipViewer;
  clip: ClipDetail;
  env: WebEnv;
  playerDb: Database;
  formData: FormData;
}

export type PlayerClipContextResult =
  | { ok: true; ctx: PlayerClipContext }
  | { ok: false; response: Response };

/** Resolves whether the signed-in player is also active staff with `clips:manage`. */
export async function resolveClipViewer(
  request: Request,
  env: WebEnv,
  player: AuthenticatedPlayerSession | null,
): Promise<ClipViewer | null> {
  if (!player) {
    return null;
  }
  let isAdmin = false;
  const adminSession = await resolveAdminSession(getAdminDb(), request, env);
  if (
    adminSession &&
    adminSession.steamId === player.steamId &&
    hasPermission(adminSession.role, "clips:manage")
  ) {
    isAdmin = true;
  }
  return { steamId: player.steamId, isAdmin };
}

export async function getDefaultPresetId(
  db: Database,
): Promise<number | null> {
  const rows = await db
    .select({ id: clipRenderPresets.id })
    .from(clipRenderPresets)
    .where(
      and(
        eq(clipRenderPresets.isDefault, true),
        eq(clipRenderPresets.isActive, true),
      ),
    )
    .limit(1);
  return rows[0]?.id ?? null;
}

export async function requirePlayerClipContext(
  context: Pick<APIContext, "request" | "params">,
): Promise<PlayerClipContextResult> {
  const env = getWebEnv();
  const playerDb = getPlayerDb();
  const player = await resolvePlayerSession(playerDb, context.request, env);
  if (!player) {
    return {
      ok: false,
      response: new Response("Sign in with Steam first.", {
        status: 401,
        headers: { "Cache-Control": "no-store, private" },
      }),
    };
  }

  const formData = await context.request.formData();
  const csrf = formData.get("_csrf");
  if (!verifyPlayerCsrfToken(player, typeof csrf === "string" ? csrf : null)) {
    return {
      ok: false,
      response: new Response("Forbidden: Invalid CSRF token", { status: 403 }),
    };
  }

  const clipId = Number.parseInt(String(context.params.id ?? ""), 10);
  const clip = Number.isFinite(clipId)
    ? await getClipDetail(getDb(), clipId)
    : null;
  const viewer = (await resolveClipViewer(context.request, env, player)) ?? {
    steamId: player.steamId,
    isAdmin: false,
  };

  if (!clip || (!viewer.isAdmin && !isClipPubliclyVisible(clip))) {
    return {
      ok: false,
      response: new Response("Clip not found.", { status: 404 }),
    };
  }

  return { ok: true, ctx: { player, viewer, clip, env, playerDb, formData } };
}

export function clipRedirect(
  clipId: number,
  params: { notice?: string; error?: string },
): Response {
  return redirectWithStatus(`/clips/${clipId}`, params);
}
