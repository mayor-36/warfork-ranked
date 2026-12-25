import { buildR2PublicUrl, getWebEnv, type WebEnv } from "./env.js";

export interface DemoPrivacyParticipant {
  nameClean: string;
  isObscured: boolean;
  isSlurRedacted: boolean;
  profileHidden: boolean;
}

export interface PublicDemoMetadata {
  demoFilename: string | null;
  demoUrl: string | null;
  hasDemoDownload: boolean;
  isSanitized: boolean;
  isDownloadSuppressed?: boolean;
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : fallback;
}

export function isNeutralDemoR2Key(
  demoR2Key: string | null | undefined,
  matchUuid: string,
): boolean {
  if (!demoR2Key) {
    return false;
  }
  const base = (demoR2Key.split("/").pop() ?? "").trim().toLowerCase();
  const safeUuid = matchUuid
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .toLowerCase();
  if (!safeUuid) {
    return false;
  }
  const expected = safeUuid.endsWith(".wfdz22")
    ? safeUuid
    : `${safeUuid}.wfdz22`;
  return base === expected;
}

/**
 * Synthesizes a sanitized `.wfdz22` demo filename from already-resolved/redacted
 * public participant names: `<YYYY-MM-DD_HH-MM>_<gametype>_<map>_<SafeP1>_vs_<SafeP2>.wfdz22`.
 */
export function synthesizeSanitizedDemoFilename(params: {
  startedAt: Date;
  gametype: string;
  mapName: string;
  participantNames: readonly string[];
  matchId?: number;
}): string {
  const dt = params.startedAt;
  const yyyy = String(dt.getUTCFullYear()).padStart(4, "0");
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  const hh = String(dt.getUTCHours()).padStart(2, "0");
  const min = String(dt.getUTCMinutes()).padStart(2, "0");

  const safeGt = sanitizeSegment(params.gametype.toLowerCase(), "duel");
  const safeMap = sanitizeSegment(params.mapName.toLowerCase(), "map");

  const safeNames = params.participantNames.map((n) =>
    sanitizeSegment(n, "Redacted"),
  );
  const vsPart =
    safeNames.length > 0
      ? safeNames.join("_vs_")
      : params.matchId !== undefined
        ? `match_${params.matchId}`
        : "match";

  return `${yyyy}-${mm}-${dd}_${hh}-${min}_${safeGt}_${safeMap}_${vsPart}.wfdz22`;
}

/**
 * Resolves public-safe `demoFilename` and `demoUrl` for a match.
 * - Whenever any participant has a hidden profile (`hide_profile = true`) or an
 *   obscured name (`obscure_name = true`), withholds public `.wfdz22` demo
 *   downloads completely because raw match-time nicknames remain embedded inside
 *   protocol-22 `CS_PLAYERINFOS` configstrings.
 * - Whenever a participant is slur-redacted or the raw demo filename/key itself
 *   triggers an active slur rule, returns a sanitized filename and routes
 *   downloads through the same-origin `/matches/<id>/demo` proxy.
 */
export function resolvePublicDemoMetadata(params: {
  matchId: number;
  matchUuid: string;
  startedAt: Date;
  gametype: string;
  mapName: string;
  rawDemoFilename: string | null;
  rawDemoR2Key: string | null;
  participants: readonly DemoPrivacyParticipant[];
  isTextSlur: (text: string) => boolean;
  env?: WebEnv;
}): PublicDemoMetadata {
  const { rawDemoFilename, rawDemoR2Key } = params;
  if (!rawDemoFilename && !rawDemoR2Key) {
    return {
      demoFilename: null,
      demoUrl: null,
      hasDemoDownload: false,
      isSanitized: false,
      isDownloadSuppressed: false,
    };
  }

  const downloadSuppressed = params.participants.some(
    (p) => p.profileHidden || p.isObscured,
  );
  if (downloadSuppressed) {
    return {
      demoFilename: null,
      demoUrl: null,
      hasDemoDownload: false,
      isSanitized: true,
      isDownloadSuppressed: true,
    };
  }

  const env = params.env ?? getWebEnv();
  const directR2Url = buildR2PublicUrl(rawDemoR2Key, env);
  const hasDemoDownload = directR2Url !== null;

  const participantNeedsSanitization = params.participants.some(
    (p) => p.isSlurRedacted,
  );
  const filenameHasSlur =
    rawDemoFilename !== null && params.isTextSlur(rawDemoFilename);
  const r2KeyHasSlur =
    rawDemoR2Key !== null &&
    !isNeutralDemoR2Key(rawDemoR2Key, params.matchUuid) &&
    params.isTextSlur(rawDemoR2Key);

  const needsSanitization =
    participantNeedsSanitization || filenameHasSlur || r2KeyHasSlur;

  if (!needsSanitization) {
    return {
      demoFilename: rawDemoFilename,
      demoUrl: directR2Url,
      hasDemoDownload,
      isSanitized: false,
      isDownloadSuppressed: false,
    };
  }

  const demoFilename = synthesizeSanitizedDemoFilename({
    startedAt: params.startedAt,
    gametype: params.gametype,
    mapName: params.mapName,
    participantNames: params.participants.map((p) => p.nameClean),
    matchId: params.matchId,
  });

  return {
    demoFilename,
    demoUrl: hasDemoDownload ? `/matches/${params.matchId}/demo` : null,
    hasDemoDownload,
    isSanitized: true,
    isDownloadSuppressed: false,
  };
}
