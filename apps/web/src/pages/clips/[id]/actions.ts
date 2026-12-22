import type { APIRoute } from "astro";
import { and, eq } from "drizzle-orm";
import { CLIP_PUBLIC_PREVIEW_MAX_BYTES, CLIP_JOB_PRIORITIES } from "@warfork-ranked/shared";
import { clipRenderJobs, clips } from "@warfork-ranked/db";
import { formString } from "../../../lib/admin/pageHelpers.js";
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
import { redirectWithStatus } from "../../../lib/admin/pageHelpers.js";

export const POST: APIRoute = async (context) => {
  const auth = await requirePlayerClipContext(context);
  if (!auth.ok) {
    return auth.response;
  }
  const { viewer, clip, playerDb, player, formData } = auth.ctx;
  const action = formString(formData, "action");

  if (action === "update_timing") {
    if (!canEditClipTiming(viewer, clip)) {
      return clipRedirect(clip.id, {
        error: "You are not allowed to edit this clip.",
      });
    }
    const start = parseClipTimeInput(formString(formData, "startTime"));
    const end = parseClipTimeInput(formString(formData, "endTime"));
    if (start === null || end === null) {
      return clipRedirect(clip.id, {
        error: "Enter times as seconds or M:SS.s.",
      });
    }
    const timing = normalizeClipTiming({
      startSec: start,
      endSec: end,
      demoDurationSec: clip.demoDurationSec,
    });
    if (!timing.ok) {
      return clipRedirect(clip.id, { error: timing.error });
    }

    const presetId = await getDefaultPresetId(playerDb);
    const now = new Date();
    await playerDb.transaction(async (tx) => {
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
    });

    return clipRedirect(clip.id, { notice: "Re-render queued." });
  }

  if (action === "hide") {
    if (!canHideClip(viewer, clip)) {
      return clipRedirect(clip.id, {
        error: "You are not allowed to hide this clip.",
      });
    }
    const now = new Date();
    await playerDb
      .update(clips)
      .set({
        isHidden: true,
        hiddenBySteamId: player.steamId,
        hiddenAt: now,
        updatedAt: now,
      })
      .where(eq(clips.id, clip.id));
    return redirectWithStatus("/clips", { notice: "Clip hidden." });
  }

  return new Response("Unknown action.", { status: 400 });
};
