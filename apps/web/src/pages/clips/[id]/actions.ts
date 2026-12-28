import type { APIRoute } from "astro";
import { and, eq, gt, sql } from "drizzle-orm";
import { CLIP_PUBLIC_PREVIEW_MAX_BYTES, CLIP_JOB_PRIORITIES } from "@warfork-ranked/shared";
import { clipRenderJobs, clips } from "@warfork-ranked/db";
import { writeAuditLog } from "../../../lib/admin/audit.js";
import {
  formString,
  getAdminClientIp,
  redirectWithStatus,
} from "../../../lib/admin/pageHelpers.js";
import { resolveAdminSession } from "../../../lib/admin/session.js";
import {
  clipRedirect,
  getDefaultPresetId,
  requirePlayerClipContext,
} from "../../../lib/clips/actionAuth.js";
import {
  canEditClipTiming,
  canHideClip,
} from "../../../lib/clips/permissions.js";
import {
  normalizeClipTiming,
  parseClipTimeInput,
} from "../../../lib/clips/timing.js";
import { getAdminDb, getDb, withPlayerScope } from "../../../lib/db.js";
import { getActivePlayerBan } from "../../../lib/playerProfileHelpers.js";

const MAX_TIMING_EDITS_PER_CLIP_HOUR = 6;

export const POST: APIRoute = async (context) => {
  const auth = await requirePlayerClipContext(context);
  if (!auth.ok) {
    return auth.response;
  }
  const { viewer, clip, playerDb, player, formData } = auth.ctx;
  const action = formString(formData, "action");
  const isOwnerOrPov =
    clip.creatorSteamId === viewer.steamId ||
    clip.povSteamId === viewer.steamId;
  const runScopedClipTx = <T>(
    fn: Parameters<typeof withPlayerScope<T>>[2],
  ): Promise<T> =>
    viewer.isAdmin && !isOwnerOrPov
      ? getAdminDb().transaction(fn)
      : withPlayerScope(playerDb, player.steamId, fn);

  if (action === "update_timing") {
    if (!canEditClipTiming(viewer, clip)) {
      return clipRedirect(clip.id, {
        error: "edit_forbidden",
      });
    }
    if (!viewer.isAdmin) {
      const activeBan = await getActivePlayerBan(getDb(), player.steamId);
      if (activeBan) {
        return clipRedirect(clip.id, {
          error: "banned",
        });
      }
    }
    const start = parseClipTimeInput(formString(formData, "startTime"));
    const end = parseClipTimeInput(formString(formData, "endTime"));
    if (start === null || end === null) {
      return clipRedirect(clip.id, {
        error: "invalid_time",
      });
    }
    const timing = normalizeClipTiming({
      startSec: start,
      endSec: end,
      demoDurationSec: clip.demoDurationSec,
    });
    if (!timing.ok) {
      return clipRedirect(clip.id, { error: "invalid_time" });
    }

    const presetId = await getDefaultPresetId(playerDb);
    const now = new Date();
    const editResult = await runScopedClipTx(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`clip_timing:${clip.id}`}))`,
      );

      if (!viewer.isAdmin) {
        const runningRows = await tx
          .select({ id: clipRenderJobs.id })
          .from(clipRenderJobs)
          .where(
            and(
              eq(clipRenderJobs.clipId, clip.id),
              eq(clipRenderJobs.jobKind, "public_preview"),
              eq(clipRenderJobs.status, "running"),
            ),
          )
          .limit(1);
        if (runningRows.length > 0) {
          return {
            ok: false as const,
            error: "currently_rendering",
          };
        }

        const recentRows = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(clipRenderJobs)
          .where(
            and(
              eq(clipRenderJobs.clipId, clip.id),
              eq(clipRenderJobs.jobKind, "public_preview"),
              gt(clipRenderJobs.createdAt, sql`now() - interval '1 hour'`),
            ),
          );
        if ((recentRows[0]?.n ?? 0) >= MAX_TIMING_EDITS_PER_CLIP_HOUR) {
          return {
            ok: false as const,
            error: "hourly_limit",
          };
        }
      }

      await tx
        .update(clips)
        .set({
          startSec: timing.startSec,
          endSec: timing.endSec,
          previewStatus: "queued",
          lastError: null,
          updatedAt: now,
        })
        .where(eq(clips.id, clip.id));

      const queued = await tx
        .update(clipRenderJobs)
        .set({ startSec: timing.startSec, endSec: timing.endSec })
        .where(
          and(
            eq(clipRenderJobs.clipId, clip.id),
            eq(clipRenderJobs.jobKind, "public_preview"),
            eq(clipRenderJobs.status, "queued"),
          ),
        )
        .returning({ id: clipRenderJobs.id });

      if (queued.length === 0) {
        await tx.insert(clipRenderJobs).values({
          jobKind: "public_preview",
          clipId: clip.id,
          presetId,
          tier: "720p60",
          codec: "h264",
          targetMaxBytes: CLIP_PUBLIC_PREVIEW_MAX_BYTES,
          startSec: timing.startSec,
          endSec: timing.endSec,
          priority: CLIP_JOB_PRIORITIES.publicTimingEdit,
          requestedBySteamId: player.steamId,
        });
      }
      return { ok: true as const };
    });

    if (!editResult.ok) {
      return clipRedirect(clip.id, { error: editResult.error });
    }

    if (viewer.isAdmin && !isOwnerOrPov) {
      const adminDb = getAdminDb();
      const adminSession = await resolveAdminSession(
        adminDb,
        context.request,
        auth.ctx.env,
      );
      if (adminSession) {
        await writeAuditLog(adminDb, {
          actorSteamId: adminSession.steamId,
          actorRole: adminSession.role,
          action: "clip.update_timing",
          targetType: "clip",
          targetId: String(clip.id),
          payload: {
            source: "public_clip_page",
            startSec: timing.startSec,
            endSec: timing.endSec,
          },
          ipAddress: getAdminClientIp(context, auth.ctx.env),
        });
      }
    }

    return clipRedirect(clip.id, { notice: "rerender_queued" });
  }

  if (action === "hide") {
    if (!canHideClip(viewer, clip)) {
      return clipRedirect(clip.id, {
        error: "hide_forbidden",
      });
    }
    const now = new Date();
    await runScopedClipTx(async (tx) => {
      await tx
        .update(clips)
        .set({
          isHidden: true,
          hiddenBySteamId: player.steamId,
          hiddenAt: now,
          updatedAt: now,
        })
        .where(eq(clips.id, clip.id));

      await tx
        .update(clipRenderJobs)
        .set({
          status: "cancelled",
          stageText: "cancelled_clip_hidden",
          finishedAt: now,
        })
        .where(
          and(
            eq(clipRenderJobs.clipId, clip.id),
            eq(clipRenderJobs.jobKind, "public_preview"),
            eq(clipRenderJobs.status, "queued"),
          ),
        );
    });

    if (viewer.isAdmin && !isOwnerOrPov) {
      const adminDb = getAdminDb();
      const adminSession = await resolveAdminSession(
        adminDb,
        context.request,
        auth.ctx.env,
      );
      if (adminSession) {
        await writeAuditLog(adminDb, {
          actorSteamId: adminSession.steamId,
          actorRole: adminSession.role,
          action: "clip.hide",
          targetType: "clip",
          targetId: String(clip.id),
          payload: { source: "public_clip_page" },
          ipAddress: getAdminClientIp(context, auth.ctx.env),
        });
      }
    }

    return redirectWithStatus("/clips", { notice: "clip_hidden" });
  }

  return new Response("Unknown action.", { status: 400 });
};
