export interface AdminJobSummaryView {
  label: string;
  summary: string;
}

const JOB_TYPE_LABELS: Readonly<Record<string, string>> = {
  "asset.upload_map": "Map Asset Upload",
  "asset.upload_hud": "HUD Asset Upload",
  "asset.sync_maps_r2": "R2 Map Sync",
  "rating.recalculate": "Rating Replay",
  "xp.recalculate": "XP Replay",
  "player.merge": "Player Account Merge",
  "match.ingest_manual": "Match Import",
  "server.test": "Connection Test",
  "server.deploy": "SFTP Asset Push",
  "server.rcon": "Server Command",
  "server.rcon_secret": "RCON Password Update",
};

export function getJobTypeLabel(
  type: string,
  params?: Record<string, unknown> | null,
): string {
  if (type === "server.rcon") {
    const cmd = typeof params?.command === "string" ? params.command : "";
    if (cmd === "ssh_restart" || cmd === "quit") {
      return "Server Restart";
    }
    if (cmd) {
      return `RCON (${cmd})`;
    }
  }
  return JOB_TYPE_LABELS[type] ?? type;
}

export function formatAdminJobSummary(job: {
  type: string;
  status: string;
  paramsJson?: Record<string, unknown> | null;
  resultJson?: Record<string, unknown> | null;
  errorText?: string | null;
}): AdminJobSummaryView {
  const label = getJobTypeLabel(job.type, job.paramsJson);

  if (job.errorText) {
    return { label, summary: job.errorText };
  }

  if (job.status === "pending" || job.status === "running") {
    return {
      label,
      summary: job.status === "running" ? "Running on worker…" : "Waiting for worker…",
    };
  }

  const res = job.resultJson ?? {};

  switch (job.type) {
    case "server.test": {
      const parts: string[] = [];
      const udp = res.udp as Record<string, unknown> | undefined;
      if (udp?.isOnline === true) {
        const map = typeof udp.mapName === "string" ? udp.mapName : "unknown map";
        const players =
          typeof udp.playerCount === "number" && typeof udp.maxPlayers === "number"
            ? `${udp.playerCount}/${udp.maxPlayers}`
            : "";
        parts.push(`Game online (${map}${players ? `, ${players}` : ""})`);
      } else {
        parts.push("Game UDP offline/unreachable");
      }

      const sftp = res.sftp as Record<string, unknown> | undefined;
      if (sftp) {
        if (sftp.ok === true && sftp.matched === true) {
          parts.push("SFTP key verified");
        } else if (sftp.ok === true && sftp.pinned === false) {
          parts.push("SFTP reachable — ready to pin SSH key");
        } else {
          parts.push(
            typeof sftp.message === "string"
              ? `SFTP: ${sftp.message}`
              : "SFTP failed",
          );
        }
      }
      return { label, summary: parts.join(" · ") };
    }

    case "server.deploy": {
      const uploaded = Array.isArray(res.uploaded) ? res.uploaded.length : 0;
      const slug = typeof res.serverSlug === "string" ? res.serverSlug : "server";
      const reloadSuffix =
        res.fsRestartQueued === true
          ? " · fs_restart queued (when empty)"
          : res.fsRestartResult &&
              typeof res.fsRestartResult === "object" &&
              (res.fsRestartResult as Record<string, unknown>).ok === true
            ? " · fs_restart executed"
            : "";
      return {
        label,
        summary: `Uploaded ${uploaded} file${uploaded === 1 ? "" : "s"} to ${slug}${reloadSuffix}`,
      };
    }

    case "server.rcon": {
      if (res.mode === "ssh_restart") {
        const out = typeof res.output === "string" ? res.output : "Restart completed";
        return { label, summary: out };
      }
      const cmd = typeof res.wireCommand === "string" ? res.wireCommand : "command";
      const latency =
        typeof res.latencyMs === "number" ? ` (${res.latencyMs}ms)` : "";
      return { label, summary: `Executed "${cmd}"${latency}` };
    }

    case "server.rcon_secret": {
      const slug = typeof res.serverSlug === "string" ? res.serverSlug : "server";
      return {
        label,
        summary:
          res.configured === true
            ? `Saved encrypted RCON password for ${slug}`
            : `Cleared RCON password for ${slug}`,
      };
    }

    case "asset.upload_map": {
      const slug = typeof res.slug === "string" ? res.slug : "map";
      const uploaded: string[] = [];
      if (res.thumbnailR2Key) uploaded.push("thumbnail");
      if (res.pk3R2Key) uploaded.push(".pk3");
      const queuedServers = Array.isArray(res.queuedDeployServers)
        ? res.queuedDeployServers.length
        : 0;
      const pushSuffix =
        queuedServers > 0
          ? ` · Queued push to ${queuedServers} server${queuedServers === 1 ? "" : "s"}`
          : "";
      return {
        label,
        summary: `Uploaded ${uploaded.join(" + ") || "assets"} for ${slug} to R2${pushSuffix}`,
      };
    }

    case "asset.upload_hud": {
      const filename = typeof res.filename === "string" ? res.filename : "HUD";
      return {
        label,
        summary: `Uploaded ${filename} to R2`,
      };
    }

    case "asset.sync_maps_r2": {
      const pk3s = Array.isArray(res.linkedPk3s) ? res.linkedPk3s.length : 0;
      const upThumbs = Array.isArray(res.uploadedThumbnails)
        ? res.uploadedThumbnails.length
        : 0;
      const linkedThumbs = Array.isArray(res.linkedThumbnails)
        ? res.linkedThumbnails.length
        : 0;
      return {
        label,
        summary: `Linked ${pk3s} .pk3(s), uploaded ${upThumbs} & linked ${linkedThumbs} thumbnail(s)`,
      };
    }

    case "rating.recalculate": {
      const replayed =
        typeof res.matchesReplayed === "number" ? res.matchesReplayed : 0;
      const rated =
        typeof res.overallPlayersRated === "number"
          ? res.overallPlayersRated
          : 0;
      return {
        label,
        summary: `Replayed ${replayed} matches across ${rated} players`,
      };
    }

    case "xp.recalculate": {
      const matchesReplayed =
        typeof res.matchesReplayed === "number" ? res.matchesReplayed : 0;
      const cupsReplayed =
        typeof res.cupsReplayed === "number" ? res.cupsReplayed : 0;
      const xpEventsCreated =
        typeof res.xpEventsCreated === "number" ? res.xpEventsCreated : 0;
      const playersWithXp =
        typeof res.playersWithXp === "number" ? res.playersWithXp : 0;
      return {
        label,
        summary: `Replayed ${matchesReplayed} matches & ${cupsReplayed} cups (${xpEventsCreated} XP events across ${playersWithXp} players)`,
      };
    }

    case "match.ingest_manual": {
      const status = typeof res.status === "string" ? res.status : "done";
      const id = res.matchId ? ` (#${res.matchId})` : "";
      return { label, summary: `Match ${status}${id}` };
    }

    case "player.merge": {
      const params = job.paramsJson ?? {};
      const altId = typeof params.altSteamId === "string" ? params.altSteamId : "alt";
      const primaryId =
        typeof params.primarySteamId === "string" ? params.primarySteamId : "primary";
      const matchesMoved =
        typeof res.matchesMoved === "number" ? res.matchesMoved : 0;
      const cupRegsMoved =
        typeof res.cupRegistrationsMoved === "number"
          ? res.cupRegistrationsMoved
          : 0;
      const matchesReplayed =
        typeof res.matchesReplayed === "number" ? res.matchesReplayed : 0;
      return {
        label,
        summary: `Merged ${altId} -> ${primaryId} (${matchesMoved} matches, ${cupRegsMoved} cup regs, ${matchesReplayed} replayed)`,
      };
    }

    default:
      return { label, summary: "Completed" };
  }
}
