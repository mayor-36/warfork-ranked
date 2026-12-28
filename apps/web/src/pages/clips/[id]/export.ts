import type { APIRoute } from "astro";
import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { clipExportRequestSchema } from "@warfork-ranked/shared";
import {
  clipExports,
  clipPermissions,
  clipRenderJobs,
  clipRenderPresets,
} from "@warfork-ranked/db";
import { getDb, withPlayerScope } from "../../../lib/db.js";
import { getActivePlayerBan } from "../../../lib/playerProfileHelpers.js";
import { formString } from "../../../lib/admin/pageHelpers.js";
import {
  clipRedirect,
  getDefaultPresetId,
  requirePlayerClipContext,
} from "../../../lib/clips/actionAuth.js";
import {
  evaluateExportQuota,
  exportJobPriority,
  getAllowedExportTiers,
} from "../../../lib/clips/permissions.js";
import {
  normalizeClipTiming,
  parseClipTimeInput,
} from "../../../lib/clips/timing.js";

export const POST: APIRoute = async (context) => {
  const auth = await requirePlayerClipContext(context);
  if (!auth.ok) {
    return auth.response;
  }
  const { viewer, clip, playerDb, player, formData } = auth.ctx;

  if (!viewer.isAdmin) {
    const activeBan = await getActivePlayerBan(getDb(), player.steamId);
    if (activeBan) {
      return clipRedirect(clip.id, {
        error: "banned",
      });
    }
  }

  const permRows = await withPlayerScope(playerDb, player.steamId, (tx) =>
    tx
      .select({
        allowedExportTiers: clipPermissions.allowedExportTiers,
        canExportAnyClip: clipPermissions.canExportAnyClip,
        dailyExportLimit: clipPermissions.dailyExportLimit,
      })
      .from(clipPermissions)
      .where(eq(clipPermissions.steamId, player.steamId))
      .limit(1),
  );
  const permission = permRows[0] ?? null;

  const allowedTiers = getAllowedExportTiers(viewer, clip, permission);
  if (allowedTiers.length === 0) {
    return clipRedirect(clip.id, {
      error: "export_forbidden",
    });
  }

  const presetRaw = formString(formData, "presetId");
  const parsedRequest = clipExportRequestSchema.safeParse({
    tier: formString(formData, "tier"),
    presetId: presetRaw ? Number.parseInt(presetRaw, 10) : null,
  });
  if (!parsedRequest.success) {
    return clipRedirect(clip.id, { error: "invalid_export" });
  }
  const { tier, presetId: requestedPresetId } = parsedRequest.data;
  if (!allowedTiers.includes(tier)) {
    return clipRedirect(clip.id, {
      error: "export_tier_forbidden",
    });
  }

  let presetId: number | null;
  if (requestedPresetId) {
    const presetRows = await playerDb
      .select({ id: clipRenderPresets.id })
      .from(clipRenderPresets)
      .where(
        and(
          eq(clipRenderPresets.id, requestedPresetId),
          eq(clipRenderPresets.isActive, true),
        ),
      )
      .limit(1);
    if (!presetRows[0]) {
      return clipRedirect(clip.id, { error: "preset_unavailable" });
    }
    presetId = presetRows[0].id;
  } else {
    presetId = await getDefaultPresetId(playerDb);
  }

  let startSec = clip.startSec;
  let endSec = clip.endSec;
  if (formString(formData, "timing") === "custom") {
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
    startSec = timing.startSec;
    endSec = timing.endSec;
  }

  const txResult = await withPlayerScope(playerDb, player.steamId, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`clip_export:${player.steamId}`}))`,
    );

    const activeRows = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(clipExports)
      .where(
        and(
          eq(clipExports.requestedBySteamId, player.steamId),
          inArray(clipExports.status, ["queued", "rendering"]),
        ),
      );
    const dailyRows = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(clipExports)
      .where(
        and(
          eq(clipExports.requestedBySteamId, player.steamId),
          ne(clipExports.status, "failed"),
          gt(clipExports.createdAt, sql`now() - interval '24 hours'`),
        ),
      );

    const quota = evaluateExportQuota({
      isAdmin: viewer.isAdmin,
      activeCount: activeRows[0]?.n ?? 0,
      dailyCount: dailyRows[0]?.n ?? 0,
      dailyLimit: permission?.dailyExportLimit ?? null,
    });
    if (!quota.ok) {
      return { ok: false as const, error: quota.error };
    }

    const [created] = await tx
      .insert(clipExports)
      .values({
        clipId: clip.id,
        requestedBySteamId: player.steamId,
        tier,
        presetId,
        startSec,
        endSec,
        status: "queued",
      })
      .returning({ id: clipExports.id });
    if (!created) {
      throw new Error("Failed to create export row.");
    }
    await tx.insert(clipRenderJobs).values({
      jobKind: "high_quality_export",
      clipId: clip.id,
      exportId: created.id,
      presetId,
      tier,
      codec: "hevc",
      targetMaxBytes: null,
      startSec,
      endSec,
      priority: exportJobPriority(tier),
      requestedBySteamId: player.steamId,
    });
    return { ok: true as const, exportId: created.id };
  });

  if (!txResult.ok) {
    return clipRedirect(clip.id, { error: "export_quota" });
  }

  return clipRedirect(clip.id, {
    notice: "export_queued",
  });
};
