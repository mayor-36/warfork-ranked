import { unlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { APIRoute } from "astro";
import { adminJobs } from "@warfork-ranked/db";
import { isSafeHudAssetFilename } from "@warfork-ranked/shared";
import { writeAuditLog } from "../../../../lib/admin/audit.js";
import {
  assertValidFormCsrf,
  getAdminClientIp,
  redirectWithStatus,
} from "../../../../lib/admin/pageHelpers.js";
import { requireAdminAuth } from "../../../../lib/admin/session.js";
import {
  MAX_PK3_BYTES,
  stageUploadBuffer,
  validateHudPk3Upload,
} from "../../../../lib/admin/uploads.js";

const MAX_HUD_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_HUD_UPLOAD_REQUEST_BYTES = 128 * 1024 * 1024;

export const POST: APIRoute = async (context) => {
  const auth = await requireAdminAuth(context, "clips:assets");
  if (!auth.ok) {
    return new Response(auth.reason, { status: auth.status });
  }

  const returnPath = "/admin/clips?tab=assets";
  let stagedName: string | null = null;

  try {
    const contentLength = Number(context.request.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_HUD_UPLOAD_REQUEST_BYTES) {
      throw new Error("Upload request exceeds 128 MB maximum size.");
    }
    const formData = await context.request.formData();
    assertValidFormCsrf(auth.session, formData);

    const hudEntry = formData.get("hud");
    if (!(hudEntry instanceof File) || hudEntry.size === 0) {
      throw new Error("Select a .pk3 or .hud file to upload.");
    }

    const rawName = hudEntry.name.trim();
    if (!isSafeHudAssetFilename(rawName)) {
      throw new Error(
        "Invalid HUD filename. Use 1-128 safe characters ending in .pk3 or .hud.",
      );
    }

    const lower = rawName.toLowerCase();
    const isPk3 = lower.endsWith(".pk3");
    if (isPk3 && hudEntry.size > MAX_PK3_BYTES) {
      throw new Error(".pk3 archive exceeds 120 MB maximum size.");
    }
    if (!isPk3 && hudEntry.size > MAX_HUD_TEXT_BYTES) {
      throw new Error(".hud file exceeds 2 MB maximum size.");
    }

    const buf = Buffer.from(await hudEntry.arrayBuffer());
    if (isPk3) {
      const validated = validateHudPk3Upload(rawName, buf);
      stagedName = await stageUploadBuffer(
        auth.env.adminUploadDir,
        "hud_pk3",
        ".pk3",
        validated.buffer,
      );
    } else {
      if (buf.includes(0)) {
        throw new Error(".hud file must be plain UTF-8 text (no binary bytes).");
      }
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(buf);
      } catch {
        throw new Error(".hud file must be valid UTF-8 text.");
      }
      stagedName = await stageUploadBuffer(
        auth.env.adminUploadDir,
        "hud_txt",
        ".hud",
        buf,
      );
    }

    const job = await auth.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(adminJobs)
        .values({
          type: "asset.upload_hud",
          status: "pending",
          requestedBySteamId: auth.session.steamId,
          paramsJson: {
            hudFilename: rawName,
            hudStagedFile: stagedName,
          },
        })
        .returning({ id: adminJobs.id });

      await writeAuditLog(tx, {
        actorSteamId: auth.session.steamId,
        actorRole: auth.session.role,
        action: "clip_hud.upload",
        targetType: "clip_hud_asset",
        targetId: rawName,
        payload: {
          jobId: inserted?.id,
          sizeBytes: buf.byteLength,
        },
        ipAddress: getAdminClientIp(context, auth.env),
      });

      return inserted;
    });

    return redirectWithStatus(returnPath, {
      notice: `Queued HUD upload job #${job?.id} for "${rawName}".`,
    });
  } catch (err: unknown) {
    if (stagedName) {
      await unlink(resolve(auth.env.adminUploadDir, stagedName)).catch(() => {});
    }
    return redirectWithStatus(returnPath, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
