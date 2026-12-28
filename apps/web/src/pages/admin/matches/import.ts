import { unlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { APIRoute } from "astro";
import { adminJobs } from "@warfork-ranked/db";
import {
  hasBotParticipant,
  manualMatchEntrySchema,
  matchLogSchema,
  synthesizeManualMatchLog,
} from "@warfork-ranked/shared";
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
  MAX_DEMO_UPLOAD_BYTES,
  MAX_MATCH_JSON_BYTES,
  stageUploadBuffer,
  validateDemoUpload,
} from "../../../lib/admin/uploads.js";

const MAX_MATCH_IMPORT_REQUEST_BYTES = 52 * 1024 * 1024;

export const POST: APIRoute = async (context) => {
  const auth = await requireAdminAuth(context, "matches:import");
  if (!auth.ok) {
    return new Response(auth.reason, { status: auth.status });
  }

  const stagedFiles: string[] = [];

  try {
    const contentLength = Number(context.request.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_MATCH_IMPORT_REQUEST_BYTES) {
      throw new Error("Match import request exceeds 52 MB maximum size.");
    }
    const formData = await context.request.formData();
    assertValidFormCsrf(auth.session, formData);

    const mode = formString(formData, "mode");
    const ip = getAdminClientIp(context, auth.env);

    if (mode === "json") {
      const jsonFile = formData.get("matchJson");
      if (!(jsonFile instanceof File) || jsonFile.size === 0) {
        throw new Error("A non-empty .json match log file is required.");
      }
      if (jsonFile.size > MAX_MATCH_JSON_BYTES) {
        throw new Error("Match JSON file exceeds 256 KB limit.");
      }

      const jsonBuf = Buffer.from(await jsonFile.arrayBuffer());
      const parsedPayload = matchLogSchema.parse(
        JSON.parse(jsonBuf.toString("utf8")),
      );
      if (hasBotParticipant(parsedPayload)) {
        throw new Error("Bot matches are not imported.");
      }

      const jsonStagedFile = await stageUploadBuffer(
        auth.env.adminUploadDir,
        "matchlog",
        ".json",
        jsonBuf,
      );
      stagedFiles.push(jsonStagedFile);

      const paramsJson: Record<string, unknown> = {
        mode: "json",
        matchUuid: parsedPayload.matchUuid,
        jsonStagedFile,
      };

      const demoFile = formData.get("demo");
      if (demoFile instanceof File && demoFile.size > 0) {
        if (demoFile.size > MAX_DEMO_UPLOAD_BYTES) {
          throw new Error("Demo file exceeds 50 MB maximum size.");
        }
        const demoBuf = Buffer.from(await demoFile.arrayBuffer());
        const validatedDemo = validateDemoUpload(demoFile.name, demoBuf);
        const demoStagedFile = await stageUploadBuffer(
          auth.env.adminUploadDir,
          "demo",
          ".wfdz22",
          validatedDemo.buffer,
        );
        stagedFiles.push(demoStagedFile);
        paramsJson.demoStagedFile = demoStagedFile;
        paramsJson.demoOriginalFilename = validatedDemo.safeFilename;
      }

      const job = await auth.db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(adminJobs)
          .values({
            type: "match.ingest_manual",
            status: "pending",
            requestedBySteamId: auth.session.steamId,
            paramsJson,
          })
          .returning({ id: adminJobs.id });

        await writeAuditLog(tx, {
          actorSteamId: auth.session.steamId,
          actorRole: auth.session.role,
          action: "match.import_json",
          targetType: "match",
          targetId: parsedPayload.matchUuid,
          payload: {
            jobId: inserted?.id,
            serverSlug: parsedPayload.serverSlug,
            map: parsedPayload.map,
            hasDemo: Boolean(paramsJson.demoStagedFile),
          },
          ipAddress: ip,
        });

        return inserted;
      });

      return redirectWithStatus("/admin/matches", {
        notice: `Queued match import job #${job?.id} for ${parsedPayload.matchUuid}.`,
      });
    }

    if (mode === "manual") {
      const forfeit = formBoolean(formData, "forfeit");
      const rawWinner = formString(formData, "forfeitWinnerTeam");
      const manualInput = manualMatchEntrySchema.parse({
        serverSlug: formString(formData, "serverSlug"),
        map: formString(formData, "map"),
        startedAt: formString(formData, "startedAt"),
        endedAt: formString(formData, "endedAt"),
        forfeit,
        forfeitWinnerTeam:
          forfeit && rawWinner !== "" ? Number.parseInt(rawWinner, 10) : null,
        p0SteamId: formString(formData, "p0SteamId"),
        p0Name: formString(formData, "p0Name"),
        p0Score: Number.parseInt(formString(formData, "p0Score"), 10),
        p0Frags: Number.parseInt(formString(formData, "p0Frags"), 10),
        p0Deaths: Number.parseInt(formString(formData, "p0Deaths"), 10),
        p1SteamId: formString(formData, "p1SteamId"),
        p1Name: formString(formData, "p1Name"),
        p1Score: Number.parseInt(formString(formData, "p1Score"), 10),
        p1Frags: Number.parseInt(formString(formData, "p1Frags"), 10),
        p1Deaths: Number.parseInt(formString(formData, "p1Deaths"), 10),
      });

      const synthesized = synthesizeManualMatchLog(manualInput);
      const [job] = await auth.db
        .insert(adminJobs)
        .values({
          type: "match.ingest_manual",
          status: "pending",
          requestedBySteamId: auth.session.steamId,
          paramsJson: {
            mode: "manual",
            matchUuid: synthesized.matchUuid,
            matchLog: synthesized,
          },
        })
        .returning({ id: adminJobs.id });

      await writeAuditLog(auth.db, {
        actorSteamId: auth.session.steamId,
        actorRole: auth.session.role,
        action: "match.import_manual",
        targetType: "match",
        targetId: synthesized.matchUuid,
        payload: {
          jobId: job?.id,
          serverSlug: synthesized.serverSlug,
          map: synthesized.map,
        },
        ipAddress: ip,
      });

      return redirectWithStatus("/admin/matches", {
        notice: `Queued manual match job #${job?.id} (${synthesized.matchUuid}).`,
      });
    }

    throw new Error(`Unsupported import mode "${mode}".`);
  } catch (err: unknown) {
    await Promise.all(
      stagedFiles.map((name) =>
        unlink(resolve(auth.env.adminUploadDir, name)).catch(() => {}),
      ),
    );
    return redirectWithStatus("/admin/matches", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
