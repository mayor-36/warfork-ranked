import { unlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { APIRoute } from "astro";
import { eq } from "drizzle-orm";
import { adminJobs, maps } from "@warfork-ranked/db";
import { hasPermission, normalizeMapSlug } from "@warfork-ranked/shared";
import { writeAuditLog } from "../../../lib/admin/audit.js";
import {
  assertValidFormCsrf,
  formBoolean,
  formString,
  getAdminClientIp,
  redirectWithStatus,
} from "../../../lib/admin/pageHelpers.js";
import { requireAdminAuth } from "../../../lib/admin/session.js";
import {
  stageUploadBuffer,
  validatePk3Upload,
  validateThumbnailUpload,
} from "../../../lib/admin/uploads.js";

export const POST: APIRoute = async (context) => {
  const auth = await requireAdminAuth(context, "maps:write");
  if (!auth.ok) {
    return new Response(auth.reason, { status: auth.status });
  }

  const stagedFiles: string[] = [];

  try {
    const formData = await context.request.formData();
    assertValidFormCsrf(auth.session, formData);

    const slug = normalizeMapSlug(formString(formData, "slug"));
    if (!slug) {
      throw new Error("Target map slug is required.");
    }

    const existing = await auth.db
      .select({ slug: maps.slug })
      .from(maps)
      .where(eq(maps.slug, slug))
      .limit(1);
    if (!existing[0]) {
      throw new Error(`Map "${slug}" does not exist. Create map metadata first.`);
    }

    const paramsJson: Record<string, unknown> = { slug };
    const thumbEntry = formData.get("thumbnail");
    if (thumbEntry instanceof File && thumbEntry.size > 0) {
      const buf = Buffer.from(await thumbEntry.arrayBuffer());
      const validated = validateThumbnailUpload(thumbEntry.name, buf);
      const stagedName = await stageUploadBuffer(
        auth.env.adminUploadDir,
        `thumb_${slug}`,
        `.${validated.ext}`,
        validated.buffer,
      );
      stagedFiles.push(stagedName);
      paramsJson.thumbnailStagedFile = stagedName;
      paramsJson.thumbnailExt = validated.ext;
      paramsJson.thumbnailContentType = validated.contentType;
    }

    const pk3Entry = formData.get("pk3");
    if (pk3Entry instanceof File && pk3Entry.size > 0) {
      const buf = Buffer.from(await pk3Entry.arrayBuffer());
      const validated = validatePk3Upload(pk3Entry.name, buf);
      const stagedName = await stageUploadBuffer(
        auth.env.adminUploadDir,
        `pk3_${slug}`,
        ".pk3",
        validated.buffer,
      );
      stagedFiles.push(stagedName);
      paramsJson.pk3StagedFile = stagedName;
      paramsJson.pk3Filename = validated.safeFilename;
    }

    if (!paramsJson.thumbnailStagedFile && !paramsJson.pk3StagedFile) {
      throw new Error("Select a thumbnail image and/or .pk3 file to upload.");
    }

    const pushToServers =
      Boolean(paramsJson.pk3StagedFile) &&
      formBoolean(formData, "pushToServers") &&
      hasPermission(auth.session.role, "servers:deploy");
    if (pushToServers) {
      paramsJson.pushToServers = true;
    }

    const [job] = await auth.db
      .insert(adminJobs)
      .values({
        type: "asset.upload_map",
        status: "pending",
        requestedBySteamId: auth.session.steamId,
        paramsJson,
      })
      .returning({ id: adminJobs.id });

    await writeAuditLog(auth.db, {
      actorSteamId: auth.session.steamId,
      actorRole: auth.session.role,
      action: "map.upload_assets",
      targetType: "map",
      targetId: slug,
      payload: {
        jobId: job?.id,
        hasThumbnail: Boolean(paramsJson.thumbnailStagedFile),
        hasPk3: Boolean(paramsJson.pk3StagedFile),
        pk3Filename: paramsJson.pk3Filename ?? null,
        pushToServers,
      },
      ipAddress: getAdminClientIp(context, auth.env),
    });

    return redirectWithStatus("/admin/maps", {
      notice: pushToServers
        ? `Queued asset upload job #${job?.id} for "${slug}". Once uploaded to R2, the .pk3 will be pushed automatically to all active game servers.`
        : `Queued asset upload job #${job?.id} for "${slug}".`,
    });
  } catch (err: unknown) {
    await Promise.all(
      stagedFiles.map((name) =>
        unlink(resolve(auth.env.adminUploadDir, name)).catch(() => {}),
      ),
    );
    return redirectWithStatus("/admin/maps", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
