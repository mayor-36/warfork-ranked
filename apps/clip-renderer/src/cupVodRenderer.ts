import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseDemoEvents,
  stripWarforkColors,
  type CupVodChapter,
  type CupVodCodec,
  type CupVodPovMode,
  type CupVodTier,
  type ParsedDemo,
} from "@warfork-ranked/shared";
import { eq } from "drizzle-orm";
import { matches, type Database } from "@warfork-ranked/db";
import { syncPersistentAssetsFromDb } from "./assets.js";
import {
  computeCupVodWatchdogTimeoutMs,
  updateCupVodProgress,
  type ClaimedCupVodJob,
  type CompletedCupVodArtifacts,
} from "./cupVodQueue.js";
import {
  computeNormalizationPlan,
  execFileAsync,
  probeMediaFile,
  type ExecFileLike,
  type LoudnessMeasurement,
  type NormalizationPlan,
} from "./encoder.js";
import type { ClipRendererEnv } from "./env.js";
import { defaultLogger, type Logger } from "./logger.js";
import { buildCupVodR2Key, type ClipR2Client } from "./r2.js";
import { captureHeadlessClip } from "./warforkHeadless.js";

export const CUP_VOD_CHUNK_DURATION_SEC = 120;
export const CUP_VOD_TITLE_CARD_DURATION_SEC = 3;
export const CUP_VOD_OUTPUT_FPS = 60;
export const CUP_VOD_AUDIO_SAMPLE_RATE = 48_000;
export const CUP_VOD_AUDIO_CHANNELS = 2;
export const CUP_VOD_VIDEO_TIMESCALE = 90_000;
export const CUP_VOD_H264_CRF = 22;
export const CUP_VOD_HEVC_CRF = 21;
export const DEFAULT_LINUX_FONT_PATH =
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

export interface CupVodTierSpec {
  tier: CupVodTier;
  width: number;
  height: number;
  fps: number;
  defaultCodec: CupVodCodec;
  crf: number;
  audioBitrateKbps: number;
  preset: string;
}

export const CUP_VOD_TIER_SPECS: Readonly<Record<CupVodTier, CupVodTierSpec>> =
  Object.freeze({
    "720p60": {
      tier: "720p60",
      width: 1280,
      height: 720,
      fps: CUP_VOD_OUTPUT_FPS,
      defaultCodec: "h264",
      crf: CUP_VOD_H264_CRF,
      audioBitrateKbps: 128,
      preset: "fast",
    },
    "1080p60": {
      tier: "1080p60",
      width: 1920,
      height: 1080,
      fps: CUP_VOD_OUTPUT_FPS,
      defaultCodec: "hevc",
      crf: CUP_VOD_HEVC_CRF,
      audioBitrateKbps: 192,
      preset: "fast",
    },
  });

export interface VodTimeChunk {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface CupVodPovResolution {
  povCleanName: string;
  povStepOffset: number;
  mode: CupVodPovMode;
  matched: boolean;
}

export interface CupVodTitleCardInput {
  competitionTitle: string;
  stageLabel: string;
  gameNumber: number;
  bestOf: number;
  mapName: string;
  player1Name: string;
  player2Name: string;
  tier: CupVodTier;
  codec: CupVodCodec;
  durationSec?: number;
  fontFile?: string | null;
  outputPath: string;
}

export interface CupVodSegmentEncodeInput {
  videoInputPattern: string;
  inputFps: number;
  startNumber: number;
  audioPath: string;
  actualLeadInSec: number;
  audioLeadInSec: number;
  segmentDurationSec: number;
  tier: CupVodTier;
  codec: CupVodCodec;
  outputPath: string;
}

export interface CupVodChapterDraft {
  title: string;
  startSec: number;
}

export interface CupVodConcatArgsInput {
  concatListPath: string;
  metadataPath: string;
  codec: CupVodCodec;
  audioBitrateKbps: number;
  audioFilter: string | null;
  outputPath: string;
}

export interface CupVodRenderDeps {
  db: Database;
  r2Client: ClipR2Client;
  env: ClipRendererEnv;
  deadlineMs?: number;
  logger?: Logger;
  execFile?: ExecFileLike;
}

function roundSec(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function sanitizeCardLine(value: string, maxLen = 96): string {
  const cleaned = stripWarforkColors(value)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLen - 3).trimEnd()}...`;
}

/**
 * Escapes dynamic text safely for FFmpeg `drawtext=text='...':expansion=none`.
 */
export function escapeDrawtextValue(value: string): string {
  return sanitizeCardLine(value)
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/'/g, "'\\''");
}

function escapeDrawtextPath(filePath: string): string {
  return filePath
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/'/g, "'\\''");
}

/**
 * Escapes values according to FFmpeg's `FFMETADATA1` format (`\`, `=`, `;`, `#`, newlines).
 */
export function escapeFfmetadataValue(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/=/g, "\\=")
    .replace(/;/g, "\\;")
    .replace(/#/g, "\\#");
}

/**
 * Escapes file paths for FFmpeg `concat` demuxer lists (`file '...'`).
 */
export function escapeConcatFilePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/'/g, "'\\''");
}

/**
 * Formats a timestamp in standard YouTube chapter style:
 * - `MM:SS` for `< 3600s` (e.g. `00:00`, `12:05`)
 * - `H:MM:SS` for `>= 3600s` (e.g. `1:03:42`)
 */
export function formatYoutubeTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Builds persisted `cup_vods.chapters_json` entries with copyable YouTube timestamps.
 */
export function buildCupVodChapters(
  drafts: readonly CupVodChapterDraft[],
): CupVodChapter[] {
  return drafts.map((draft) => {
    const startSec = roundSec(Math.max(0, draft.startSec));
    return {
      title: sanitizeCardLine(draft.title, 120),
      startSec,
      timestamp: formatYoutubeTimestamp(startSec),
    };
  });
}

/**
 * Generates FFmpeg `FFMETADATA1` text containing global tags and chapter markers.
 */
export function buildFfmetadataContent(
  metadata: {
    title: string;
    artist?: string;
    comment?: string;
  },
  chapters: readonly CupVodChapter[],
  totalDurationSec: number,
): string {
  const lines: string[] = [
    ";FFMETADATA1",
    `title=${escapeFfmetadataValue(metadata.title)}`,
    `artist=${escapeFfmetadataValue(metadata.artist ?? "Warfork Ranked")}`,
  ];
  if (metadata.comment && metadata.comment.trim().length > 0) {
    lines.push(`comment=${escapeFfmetadataValue(metadata.comment)}`);
  }

  const totalMs = Math.max(0, Math.round(totalDurationSec * 1000));
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]!;
    const startMs = Math.max(0, Math.round(ch.startSec * 1000));
    const nextStartMs =
      i + 1 < chapters.length
        ? Math.max(startMs, Math.round(chapters[i + 1]!.startSec * 1000))
        : Math.max(startMs, totalMs);
    const endMs = nextStartMs > startMs ? nextStartMs : startMs + 1000;

    lines.push(
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      `START=${startMs}`,
      `END=${endMs}`,
      `title=${escapeFfmetadataValue(ch.title)}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Slices `[startSec, endSec]` into uniform chunks (default 120s) to bound peak
 * NVMe scratch usage. Merges any trailing sliver `< 2s` into the preceding chunk
 * so Warfork `demoavi` never receives a tiny sub-second tail job.
 */
export function sliceTimeRangeIntoChunks(
  startSec: number,
  endSec: number,
  chunkDurationSec: number = CUP_VOD_CHUNK_DURATION_SEC,
): VodTimeChunk[] {
  const safeStart = Math.max(0, Number.isFinite(startSec) ? startSec : 0);
  const safeEnd = Math.max(safeStart, Number.isFinite(endSec) ? endSec : safeStart);
  if (safeEnd - safeStart < 0.5) {
    return [];
  }

  const step = Math.max(1, Number.isFinite(chunkDurationSec) ? chunkDurationSec : CUP_VOD_CHUNK_DURATION_SEC);
  const chunks: VodTimeChunk[] = [];
  let cursor = safeStart;
  let index = 0;

  while (cursor < safeEnd - 0.001) {
    let chunkEnd = Math.min(safeEnd, cursor + step);
    const remaining = safeEnd - chunkEnd;
    if (remaining > 0 && remaining < 2) {
      chunkEnd = safeEnd;
    }

    const roundedStart = roundSec(cursor);
    const roundedEnd = roundSec(chunkEnd);
    chunks.push({
      index,
      startSec: roundedStart,
      endSec: roundedEnd,
      durationSec: roundSec(roundedEnd - roundedStart),
    });

    cursor = chunkEnd;
    index += 1;
  }

  return chunks;
}

/**
 * Determines `[fightStartSec, demoDurationSec]` from a parsed demo.
 */
export function resolveDemoPlaybackWindow(parsed: ParsedDemo): {
  fightStartSec: number;
  demoDurationSec: number;
} {
  const headerDur =
    parsed.header?.duration && Number.isFinite(parsed.header.duration)
      ? parsed.header.duration
      : 0;
  const demoDurationSec = roundSec(Math.max(headerDur, parsed.lastDemoSec ?? 0));
  let fightStartSec =
    parsed.fightStartSec !== null &&
    Number.isFinite(parsed.fightStartSec) &&
    parsed.fightStartSec >= 0
      ? roundSec(parsed.fightStartSec)
      : 0;

  if (demoDurationSec > 0 && fightStartSec >= demoDurationSec - 0.5) {
    fightStartSec = 0;
  }

  return { fightStartSec, demoDurationSec };
}

/**
 * Resolves POV offset for `player1`, `player2`, or `auto_chase`:
 * - Filters `parsed.players` to active combatants when available so spectators
 *   in lower entity slots do not shift Warfork's multipov `weapnext` offset.
 * - `auto_chase` returns `povStepOffset = 0` so Warfork uses default multipov chasecam.
 */
export function resolveCupVodPov(
  parsed: ParsedDemo,
  options: {
    povMode: CupVodPovMode;
    povSteamId: string | null;
    player1SteamId: string | null;
    player2SteamId: string | null;
    player1Name: string;
    player2Name: string;
  },
): CupVodPovResolution {
  if (options.povMode === "auto_chase") {
    return {
      povCleanName: "auto_chase",
      povStepOffset: 0,
      mode: "auto_chase",
      matched: true,
    };
  }

  const combatEnts = new Set<number>();
  for (const ev of parsed.events) {
    if (ev.type !== "award") {
      if (ev.victimEnt > 0) combatEnts.add(ev.victimEnt);
      if (ev.attackerEnt > 0) combatEnts.add(ev.attackerEnt);
    }
  }
  const allPlayers = Object.values(parsed.players).sort(
    (a, b) => a.entNum - b.entNum,
  );
  const activePlayers =
    combatEnts.size >= 2
      ? allPlayers.filter((p) => combatEnts.has(p.entNum))
      : allPlayers;

  const isP2 = options.povMode === "player2";
  const targetSteamId =
    options.povSteamId ??
    (isP2 ? options.player2SteamId : options.player1SteamId);
  const targetName = isP2 ? options.player2Name : options.player1Name;

  const idx = activePlayers.findIndex(
    (p) =>
      (targetSteamId && p.steamId === targetSteamId) ||
      (targetName.length > 0 &&
        p.cleanName.toLowerCase() === targetName.toLowerCase()),
  );

  if (idx >= 0) {
    return {
      povCleanName: activePlayers[idx]!.cleanName || targetName,
      povStepOffset: idx,
      mode: options.povMode,
      matched: true,
    };
  }

  return {
    povCleanName: targetName,
    povStepOffset: isP2 && activePlayers.length >= 2 ? 1 : 0,
    mode: options.povMode,
    matched: false,
  };
}

function buildUniformVideoCodecArgs(
  codec: CupVodCodec,
  tier: CupVodTier,
): string[] {
  const spec = CUP_VOD_TIER_SPECS[tier];
  const common = [
    "-r",
    String(spec.fps),
    "-g",
    String(spec.fps * 2),
    "-pix_fmt",
    "yuv420p",
    "-video_track_timescale",
    String(CUP_VOD_VIDEO_TIMESCALE),
    "-threads",
    "2",
  ];

  if (codec === "hevc") {
    return [
      "-c:v",
      "libx265",
      "-preset",
      spec.preset,
      "-crf",
      String(CUP_VOD_HEVC_CRF),
      "-tag:v",
      "hvc1",
      "-x265-params",
      "pools=2:frame-threads=2:repeat-headers=1",
      ...common,
    ];
  }

  return [
    "-c:v",
    "libx264",
    "-preset",
    spec.preset,
    "-crf",
    String(CUP_VOD_H264_CRF),
    ...common,
  ];
}

function buildUniformAudioCodecArgs(audioBitrateKbps: number): string[] {
  return [
    "-c:a",
    "aac",
    "-ar",
    String(CUP_VOD_AUDIO_SAMPLE_RATE),
    "-ac",
    String(CUP_VOD_AUDIO_CHANNELS),
    "-b:a",
    `${audioBitrateKbps}k`,
  ];
}

/**
 * Builds FFmpeg arguments for a 3-second uniform title card segment using
 * `lavfi` color + silent audio and escaped `drawtext` overlays.
 */
export function buildTitleCardFfmpegArgs(input: CupVodTitleCardInput): string[] {
  const spec = CUP_VOD_TIER_SPECS[input.tier];
  const durationSec = roundSec(
    Math.max(1, input.durationSec ?? CUP_VOD_TITLE_CARD_DURATION_SEC),
  );
  const scale = input.tier === "1080p60" ? 1 : 2 / 3;
  const px = (n: number): number => Math.round(n * scale);

  const fontPart =
    input.fontFile && input.fontFile.trim().length > 0
      ? `fontfile='${escapeDrawtextPath(input.fontFile)}':`
      : "";

  const textFiles = (
    input as CupVodTitleCardInput & {
      textFiles?: {
        line1: string;
        line2: string;
        line3: string;
        line4: string;
      };
    }
  ).textFiles;

  const lineExpr = (
    raw: string,
    filePath: string | undefined,
  ): string =>
    filePath
      ? `expansion=none:textfile='${escapeDrawtextPath(filePath)}'`
      : `expansion=none:text='${escapeDrawtextValue(raw)}'`;

  const line1Part = lineExpr(input.competitionTitle, textFiles?.line1);
  const line2Part = lineExpr(
    `${input.stageLabel} - Game ${input.gameNumber} of Bo${input.bestOf}`,
    textFiles?.line2,
  );
  const line3Part = lineExpr(`Map: ${input.mapName}`, textFiles?.line3);
  const line4Part = lineExpr(
    `${input.player1Name} vs ${input.player2Name}`,
    textFiles?.line4,
  );

  const barW = Math.round(spec.width * 0.62);
  const barH = px(4);
  const vf = [
    `drawbox=x=(w-${barW})/2:y=h/2-${px(12)}:w=${barW}:h=${barH}:color=#38bdf8@0.9:t=fill`,
    `drawtext=${fontPart}${line1Part}:fontcolor=#38bdf8:fontsize=${px(34)}:x=(w-text_w)/2:y=h/2-${px(130)}`,
    `drawtext=${fontPart}${line2Part}:fontcolor=#f8fafc:fontsize=${px(46)}:x=(w-text_w)/2:y=h/2-${px(74)}`,
    `drawtext=${fontPart}${line3Part}:fontcolor=#cbd5e1:fontsize=${px(36)}:x=(w-text_w)/2:y=h/2+${px(24)}`,
    `drawtext=${fontPart}${line4Part}:fontcolor=#ffffff:fontsize=${px(44)}:x=(w-text_w)/2:y=h/2+${px(82)}`,
    "format=yuv420p",
    "setsar=1",
  ].join(",");

  return [
    "-y",
    "-hide_banner",
    "-f",
    "lavfi",
    "-i",
    `color=c=#0b1220:s=${spec.width}x${spec.height}:r=${spec.fps}:d=${durationSec}`,
    "-f",
    "lavfi",
    "-i",
    `anullsrc=channel_layout=stereo:sample_rate=${CUP_VOD_AUDIO_SAMPLE_RATE}`,
    "-t",
    String(durationSec),
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-vf",
    vf,
    ...buildUniformVideoCodecArgs(input.codec, input.tier),
    ...buildUniformAudioCodecArgs(spec.audioBitrateKbps),
    "-shortest",
    "-movflags",
    "+faststart",
    input.outputPath,
  ];
}

/**
 * Builds FFmpeg arguments to encode a single 120s captured chunk into a uniform
 * intermediate segment (`60fps`, `yuv420p`, `48kHz` stereo AAC).
 */
export function buildCupVodSegmentEncodeArgs(
  input: CupVodSegmentEncodeInput,
): string[] {
  const spec = CUP_VOD_TIER_SPECS[input.tier];
  const videoLeadIn = roundSec(Math.max(0, input.actualLeadInSec));
  const audioLeadIn = roundSec(Math.max(0, input.audioLeadInSec));
  const dur = roundSec(Math.max(0.5, input.segmentDurationSec));

  return [
    "-y",
    "-hide_banner",
    ...(videoLeadIn > 0.001 ? ["-ss", String(videoLeadIn)] : []),
    "-framerate",
    String(input.inputFps),
    ...(input.startNumber > 0 ? ["-start_number", String(input.startNumber)] : []),
    "-i",
    input.videoInputPattern,
    ...(audioLeadIn > 0.001 ? ["-ss", String(audioLeadIn)] : []),
    "-i",
    input.audioPath,
    "-t",
    String(dur),
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-vf",
    `scale=${spec.width}:${spec.height}:force_original_aspect_ratio=decrease,pad=${spec.width}:${spec.height}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
    ...buildUniformVideoCodecArgs(input.codec, input.tier),
    ...buildUniformAudioCodecArgs(spec.audioBitrateKbps),
    "-shortest",
    "-movflags",
    "+faststart",
    input.outputPath,
  ];
}

/**
 * Builds final concat + `-16 LUFS` audio normalization + `FFMETADATA1` chapter
 * embedding arguments using `-c:v copy` over the uniform segments.
 */
export function buildVodConcatCommandArgs(
  input: CupVodConcatArgsInput,
): string[] {
  return [
    "-y",
    "-hide_banner",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    input.concatListPath,
    "-i",
    input.metadataPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0",
    "-map_metadata",
    "1",
    "-map_chapters",
    "1",
    "-c:v",
    "copy",
    ...(input.codec === "hevc" ? ["-tag:v", "hvc1"] : []),
    ...(input.audioFilter ? ["-af", input.audioFilter] : []),
    ...buildUniformAudioCodecArgs(input.audioBitrateKbps),
    "-movflags",
    "+faststart",
    input.outputPath,
  ];
}

function parseEbur128Summary(
  stderr: string,
  sourceLabel: string,
): LoudnessMeasurement {
  const summaryIdx = stderr.lastIndexOf("Summary:");
  const summary = summaryIdx >= 0 ? stderr.slice(summaryIdx) : stderr;
  const iMatch = summary.match(/I:\s*([-\d.]+)\s*LUFS/);
  const lraMatch = summary.match(/LRA:\s*([-\d.]+)\s*LU/);
  const tpMatch = summary.match(/Peak:\s*([-\d.]+)\s*dBFS/);

  const integratedLufs = iMatch?.[1] ? Number.parseFloat(iMatch[1]) : Number.NaN;
  const lra = lraMatch?.[1] ? Number.parseFloat(lraMatch[1]) : Number.NaN;
  const truePeakDb = tpMatch?.[1] ? Number.parseFloat(tpMatch[1]) : Number.NaN;

  if (!Number.isFinite(integratedLufs)) {
    throw new Error(
      `Unable to parse EBU R128 integrated loudness for "${sourceLabel}".`,
    );
  }

  return {
    integratedLufs,
    truePeakDb: Number.isFinite(truePeakDb) ? truePeakDb : null,
    lra: Number.isFinite(lra) ? lra : null,
  };
}

async function measureConcatAudioLoudness(
  concatListPath: string,
  options: { ffmpegPath: string; timeoutMs: number; execFile: ExecFileLike },
): Promise<LoudnessMeasurement> {
  const nullSink = process.platform === "win32" ? "NUL" : "/dev/null";
  const { stderr } = await options.execFile(
    options.ffmpegPath,
    [
      "-hide_banner",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-af",
      "ebur128=peak=true:framelog=verbose",
      "-vn",
      "-sn",
      "-dn",
      "-f",
      "null",
      nullSink,
    ],
    { timeout: options.timeoutMs },
  );
  return parseEbur128Summary(stderr, concatListPath);
}

/**
 * Renders a full-series stitched competition VOD end-to-end:
 * 1. Syncs persistent custom map/HUD assets once per job.
 * 2. Iterates `sourceMatches` in series order; downloads each `.wfdz22`,
 *    resolves POV (`player1`, `player2`, or `auto_chase`), slices
 *    `[fightStartSec, demoDurationSec]` into 120s chunks, captures + encodes
 *    each uniform intermediate segment, updates progress/heartbeat, and
 *    deletes raw chunk frames + WAV + demo immediately to keep scratch < 2.5 GB.
 * 3. Generates optional 3s `lavfi`/`drawtext` title cards before each map.
 * 4. Measures integrated loudness across the concat stream, stitches with
 *    `-16 LUFS` normalization + `FFMETADATA1` chapters + `-movflags +faststart`.
 * 5. Uploads final MP4 to R2 at `competitions/vods/{YYYY}/{MM}/comp_...mp4`.
 */
export async function executeCupVodJob(
  vod: ClaimedCupVodJob,
  deps: CupVodRenderDeps,
): Promise<CompletedCupVodArtifacts> {
  const logger = deps.logger ?? defaultLogger;
  const execFn = deps.execFile ?? execFileAsync;
  const spec = CUP_VOD_TIER_SPECS[vod.tier];
  const watchdogMs = computeCupVodWatchdogTimeoutMs(vod.sourceMatches.length);
  const deadlineMs = deps.deadlineMs ?? Date.now() + watchdogMs;
  const jobScratchDir = join(
    deps.env.clipScratchDir,
    `cup_vod_${vod.id}_${Date.now()}`,
  );
  const segmentsDir = join(jobScratchDir, "segments");
  await mkdir(segmentsDir, { recursive: true });

  const remainingTimeoutMs = (stageLabel: string, capMs?: number): number => {
    const rem = deadlineMs - Date.now();
    if (rem <= 5_000) {
      throw new Error(
        `Cup VOD #${vod.id} exceeded ${Math.round(watchdogMs / 60_000)}m watchdog deadline during ${stageLabel}.`,
      );
    }
    return capMs !== undefined ? Math.min(rem, capMs) : rem;
  };

  const safeUpdateProgress = async (
    pct: number,
    stage: string,
  ): Promise<void> => {
    try {
      await updateCupVodProgress(deps.db, vod.id, pct, stage);
    } catch (err: unknown) {
      logger.warn("cup_vod_progress_update_failed", {
        vodId: vod.id,
        pct,
        stage,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    await safeUpdateProgress(4, "preparing_assets");
    await syncPersistentAssetsFromDb(deps.db, deps.r2Client, {
      clientBasewfDir: join(deps.env.warforkClientDir, "basewf"),
      assetsBasewfDir: deps.env.clipAssetsDir,
      logger,
    });

    const fontFile = existsSync(DEFAULT_LINUX_FONT_PATH)
      ? DEFAULT_LINUX_FONT_PATH
      : null;
    const segmentPaths: string[] = [];
    const chapterDrafts: CupVodChapterDraft[] = [];
    let cumulativeOffsetSec = 0;

    const totalMaps = vod.sourceMatches.length;
    const mapProgressSpan = 76 / Math.max(1, totalMaps);

    for (let mapIdx = 0; mapIdx < totalMaps; mapIdx++) {
      const sourceMatch = vod.sourceMatches[mapIdx]!;
      if (!sourceMatch.demoR2Key) {
        throw new Error(
          `Match #${sourceMatch.id} has no demoR2Key; cannot render cup VOD #${vod.id}.`,
        );
      }

      const mapBasePct = 6 + mapIdx * mapProgressSpan;
      await safeUpdateProgress(
        mapBasePct,
        `downloading_demo_map_${mapIdx + 1}_of_${totalMaps}`,
      );
      remainingTimeoutMs(`demo download map ${mapIdx + 1}`);

      const mapScratchDir = join(jobScratchDir, `map_${mapIdx}`);
      await mkdir(mapScratchDir, { recursive: true });
      const localDemoPath = join(mapScratchDir, `match_${sourceMatch.id}.wfdz22`);

      let parsed: ParsedDemo;
      let resolvedMapName: string;
      let fightStartSec: number;
      let demoDurationSec: number;
      let pov: CupVodPovResolution;

      try {
        // CB-G3-02: Refresh matches.demo_r2_key immediately before downloading so
        // concurrent worker demoPrivacySyncLoop migrations don't cause NoSuchKey.
        const freshKeyRows = await deps.db
          .select({ demoR2Key: matches.demoR2Key })
          .from(matches)
          .where(eq(matches.id, sourceMatch.id))
          .limit(1)
          .catch(() => []);
        let activeDemoKey = freshKeyRows[0]?.demoR2Key ?? sourceMatch.demoR2Key;
        let demoBytes: Buffer;
        try {
          demoBytes = await deps.r2Client.downloadObject(activeDemoKey);
        } catch (dlErr: unknown) {
          const e = dlErr as {
            name?: string;
            Code?: string;
            code?: string;
            $metadata?: { httpStatusCode?: number };
          };
          const isNotFound =
            e?.name === "NoSuchKey" ||
            e?.Code === "NoSuchKey" ||
            e?.code === "NoSuchKey" ||
            e?.$metadata?.httpStatusCode === 404;
          if (!isNotFound) throw dlErr;
          const retryRows = await deps.db
            .select({ demoR2Key: matches.demoR2Key })
            .from(matches)
            .where(eq(matches.id, sourceMatch.id))
            .limit(1)
            .catch(() => []);
          const retryKey = retryRows[0]?.demoR2Key;
          if (!retryKey || retryKey === activeDemoKey) throw dlErr;
          activeDemoKey = retryKey;
          demoBytes = await deps.r2Client.downloadObject(activeDemoKey);
        }
        await writeFile(localDemoPath, demoBytes);
        parsed = parseDemoEvents(demoBytes);

        resolvedMapName =
          sourceMatch.mapName?.trim() ||
          parsed.header?.mapname?.trim() ||
          "unknown";
        const window = resolveDemoPlaybackWindow(parsed);
        fightStartSec = window.fightStartSec;
        demoDurationSec = window.demoDurationSec;

        pov = resolveCupVodPov(parsed, {
          povMode: vod.povMode,
          povSteamId: vod.povSteamId,
          player1SteamId: vod.cupMatch.player1SteamId,
          player2SteamId: vod.cupMatch.player2SteamId,
          player1Name: vod.cupMatch.player1Name,
          player2Name: vod.cupMatch.player2Name,
        });
        if (!pov.matched) {
          logger.warn("cup_vod_pov_fallback", {
            vodId: vod.id,
            matchId: sourceMatch.id,
            povMode: vod.povMode,
            povStepOffset: pov.povStepOffset,
          });
        }
      } catch (err) {
        await rm(mapScratchDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }

      const chunks = sliceTimeRangeIntoChunks(
        fightStartSec,
        demoDurationSec,
        CUP_VOD_CHUNK_DURATION_SEC,
      );
      if (chunks.length === 0) {
        await rm(mapScratchDir, { recursive: true, force: true }).catch(() => {});
        throw new Error(
          `Match #${sourceMatch.id} demo window [${fightStartSec}, ${demoDurationSec}] is too short to render.`,
        );
      }

      chapterDrafts.push({
        title: `Map ${mapIdx + 1}: ${resolvedMapName}`,
        startSec: cumulativeOffsetSec,
      });

      if (vod.includeTitleCards) {
        await safeUpdateProgress(
          mapBasePct + 1,
          `rendering_title_card_map_${mapIdx + 1}`,
        );
        const cardPath = join(segmentsDir, `card_m${String(mapIdx).padStart(2, "0")}.mp4`);
        const l1Path = join(mapScratchDir, `card_m${String(mapIdx).padStart(2, "0")}_l1.txt`);
        const l2Path = join(mapScratchDir, `card_m${String(mapIdx).padStart(2, "0")}_l2.txt`);
        const l3Path = join(mapScratchDir, `card_m${String(mapIdx).padStart(2, "0")}_l3.txt`);
        const l4Path = join(mapScratchDir, `card_m${String(mapIdx).padStart(2, "0")}_l4.txt`);
        await Promise.all([
          writeFile(l1Path, sanitizeCardLine(vod.competition.title), "utf8"),
          writeFile(
            l2Path,
            sanitizeCardLine(
              `${vod.cupMatch.stageLabel} - Game ${sourceMatch.gameNumber} of Bo${vod.cupMatch.bestOf}`,
            ),
            "utf8",
          ),
          writeFile(l3Path, sanitizeCardLine(`Map: ${resolvedMapName}`), "utf8"),
          writeFile(
            l4Path,
            sanitizeCardLine(
              `${vod.cupMatch.player1Name} vs ${vod.cupMatch.player2Name}`,
            ),
            "utf8",
          ),
        ]);
        const cardArgs = buildTitleCardFfmpegArgs({
          competitionTitle: vod.competition.title,
          stageLabel: vod.cupMatch.stageLabel,
          gameNumber: sourceMatch.gameNumber,
          bestOf: vod.cupMatch.bestOf,
          mapName: resolvedMapName,
          player1Name: vod.cupMatch.player1Name,
          player2Name: vod.cupMatch.player2Name,
          tier: vod.tier,
          codec: vod.codec,
          durationSec: CUP_VOD_TITLE_CARD_DURATION_SEC,
          fontFile,
          outputPath: cardPath,
          textFiles: {
            line1: l1Path,
            line2: l2Path,
            line3: l3Path,
            line4: l4Path,
          },
        } as CupVodTitleCardInput & {
          textFiles: { line1: string; line2: string; line3: string; line4: string };
        });
        await execFn(deps.env.ffmpegPath, cardArgs, {
          timeout: remainingTimeoutMs(`title card map ${mapIdx + 1}`, 60_000),
        });
        const cardProbe = await probeMediaFile(cardPath, {
          ffprobePath: deps.env.ffprobePath,
          execFile: execFn,
        });
        segmentPaths.push(cardPath);
        cumulativeOffsetSec +=
          cardProbe.durationSec > 0
            ? cardProbe.durationSec
            : CUP_VOD_TITLE_CARD_DURATION_SEC;
      }

      const chunkProgressSpan = (mapProgressSpan - 2) / chunks.length;
      try {
        for (const chunk of chunks) {
          remainingTimeoutMs(`map ${mapIdx + 1} chunk ${chunk.index + 1}`);
          const chunkScratchDir = join(
            mapScratchDir,
            `chunk_${String(chunk.index).padStart(3, "0")}`,
          );
          await mkdir(chunkScratchDir, { recursive: true });

          const chunkBasePct = mapBasePct + 2 + chunk.index * chunkProgressSpan;
          const chunkStage = `map_${mapIdx + 1}_of_${totalMaps}_chunk_${chunk.index + 1}_of_${chunks.length}`;
          const segPath = join(
            segmentsDir,
            `seg_m${String(mapIdx).padStart(2, "0")}_c${String(chunk.index).padStart(3, "0")}.mp4`,
          );

          try {
            let lastReportedChunkPct = -1;
            const capture = await captureHeadlessClip({
              demoFilePath: localDemoPath,
              povCleanName: pov.povCleanName,
              povStepOffset: pov.povStepOffset,
              startSec: chunk.startSec,
              endSec: chunk.endSec,
              tier: vod.tier,
              presetCfg: vod.presetCfg,
              warforkClientDir: deps.env.warforkClientDir,
              clipAssetsDir: deps.env.clipAssetsDir,
              scratchDir: chunkScratchDir,
              xvfbDisplay: deps.env.xvfbDisplay,
              ffmpegPath: deps.env.ffmpegPath,
              deadlineMs,
              logger,
              onProgress: async (subPct) => {
                const mapped = Math.round(
                  chunkBasePct + (Math.max(0, Math.min(100, subPct)) / 100) * chunkProgressSpan * 0.78,
                );
                if (mapped >= lastReportedChunkPct + 2) {
                  lastReportedChunkPct = mapped;
                  await safeUpdateProgress(mapped, chunkStage);
                }
              },
            });

            await safeUpdateProgress(
              chunkBasePct + chunkProgressSpan * 0.82,
              `encoding_${chunkStage}`,
            );

            const segArgs = buildCupVodSegmentEncodeArgs({
              videoInputPattern: capture.videoInputPattern,
              inputFps: capture.captureFps,
              startNumber: capture.firstFrameNumber,
              audioPath: capture.audioPath,
              actualLeadInSec: capture.actualLeadInSec,
              audioLeadInSec: capture.audioLeadInSec,
              segmentDurationSec: capture.clipDurationSec,
              tier: vod.tier,
              codec: vod.codec,
              outputPath: segPath,
            });
            await execFn(deps.env.ffmpegPath, segArgs, {
              timeout: remainingTimeoutMs(`encode ${chunkStage}`, 15 * 60_000),
            });

            const segProbe = await probeMediaFile(segPath, {
              ffprobePath: deps.env.ffprobePath,
              execFile: execFn,
            });
            if (!segProbe.hasVideo || !segProbe.hasAudio || segProbe.durationSec < 0.2) {
              throw new Error(
                `Intermediate segment "${segPath}" is invalid (hasVideo=${segProbe.hasVideo}, hasAudio=${segProbe.hasAudio}, duration=${segProbe.durationSec}s).`,
              );
            }

            segmentPaths.push(segPath);
            cumulativeOffsetSec += segProbe.durationSec;

            await safeUpdateProgress(
              chunkBasePct + chunkProgressSpan,
              `encoded_${chunkStage}`,
            );
          } finally {
            // Immediately remove raw JPEG frames, WAV, and temporary demo overlay
            // so peak NVMe scratch remains well below 2.5 GB.
            await rm(chunkScratchDir, { recursive: true, force: true }).catch(
              () => {},
            );
          }
        }
      } finally {
        await rm(mapScratchDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    const totalDurationSec = roundSec(cumulativeOffsetSec);
    const chapters = buildCupVodChapters(chapterDrafts);
    const concatListPath = join(jobScratchDir, "concat.txt");
    const metadataPath = join(jobScratchDir, "ffmetadata.txt");
    const outputVideoPath = join(jobScratchDir, "stitched_vod.mp4");

    await writeFile(
      concatListPath,
      `${segmentPaths.map((p) => `file '${escapeConcatFilePath(p)}'`).join("\n")}\n`,
      "utf8",
    );

    const seriesTitle = `${vod.competition.title} — ${vod.cupMatch.stageLabel}: ${vod.cupMatch.player1Name} vs ${vod.cupMatch.player2Name}`;
    await writeFile(
      metadataPath,
      buildFfmetadataContent(
        {
          title: seriesTitle,
          artist: "Warfork Ranked",
          comment: `Match ${vod.cupMatch.matchKey} (${vod.cupMatch.player1Wins}-${vod.cupMatch.player2Wins})`,
        },
        chapters,
        totalDurationSec,
      ),
      "utf8",
    );

    await safeUpdateProgress(85, "normalizing_audio");
    let loudnessPlan: NormalizationPlan | null = null;
    try {
      const measured = await measureConcatAudioLoudness(concatListPath, {
        ffmpegPath: deps.env.ffmpegPath,
        timeoutMs: remainingTimeoutMs("loudness measurement", 10 * 60_000),
        execFile: execFn,
      });
      loudnessPlan = computeNormalizationPlan(measured);
    } catch (err: unknown) {
      logger.warn("cup_vod_loudness_measure_failed", {
        vodId: vod.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (loudnessPlan?.reason === "silent") {
      throw new Error(
        `Stitched cup VOD #${vod.id} has silent audio (measuredLufs=${loudnessPlan.measuredLufs}).`,
      );
    }

    await safeUpdateProgress(89, "stitching_vod");
    const concatArgs = buildVodConcatCommandArgs({
      concatListPath,
      metadataPath,
      codec: vod.codec,
      audioBitrateKbps: spec.audioBitrateKbps,
      audioFilter:
        loudnessPlan && loudnessPlan.shouldNormalize ? loudnessPlan.filter : null,
      outputPath: outputVideoPath,
    });
    await execFn(deps.env.ffmpegPath, concatArgs, {
      timeout: remainingTimeoutMs("final concat", 20 * 60_000),
    });

    const finalProbe = await probeMediaFile(outputVideoPath, {
      ffprobePath: deps.env.ffprobePath,
      execFile: execFn,
    });
    if (!finalProbe.hasVideo || !finalProbe.hasAudio || finalProbe.durationSec < 0.5) {
      throw new Error(
        `Final stitched cup VOD #${vod.id} is invalid (hasVideo=${finalProbe.hasVideo}, hasAudio=${finalProbe.hasAudio}, duration=${finalProbe.durationSec}s).`,
      );
    }

    // Free intermediate segment disk space prior to uploading the final MP4.
    await rm(segmentsDir, { recursive: true, force: true }).catch(() => {});

    await safeUpdateProgress(95, "uploading_r2");
    remainingTimeoutMs("R2 upload");
    const now = new Date();
    const r2Key = buildCupVodR2Key(
      vod.competitionId,
      vod.cupMatchId,
      vod.id,
      now,
    );
    const uploaded = await deps.r2Client.uploadFile(r2Key, outputVideoPath, {
      contentType: "video/mp4",
      contentDisposition: `attachment; filename="warfork_cup_${vod.competition.slug}_${vod.cupMatch.matchKey}_vod_${vod.id}.mp4"`,
      cacheControl: "private, max-age=86400",
    });

    logger.info("cup_vod_rendered", {
      vodId: vod.id,
      competitionId: vod.competitionId,
      cupMatchId: vod.cupMatchId,
      tier: vod.tier,
      codec: vod.codec,
      povMode: vod.povMode,
      r2Key: uploaded.key,
      fileSizeBytes: uploaded.sizeBytes,
      durationSec: finalProbe.durationSec,
      chapterCount: chapters.length,
    });

    return {
      r2Key: uploaded.key,
      fileSizeBytes: uploaded.sizeBytes,
      durationSec: finalProbe.durationSec,
      chapters,
    };
  } finally {
    await rm(jobScratchDir, { recursive: true, force: true }).catch(() => {});
  }
}
