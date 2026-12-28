import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  CLIP_PUBLIC_PREVIEW_MAX_BYTES,
  type ClipCodec,
  type ClipRenderTier,
} from "@warfork-ranked/shared";
import { defaultLogger, type Logger } from "./logger.js";

export interface RenderTierSpec {
  tier: ClipRenderTier;
  width: number;
  height: number;
  fps: number;
  defaultCodec: ClipCodec;
  audioBitrateKbps: number;
  timeoutMs: number;
}

export const RENDER_TIER_SPECS: Readonly<Record<ClipRenderTier, RenderTierSpec>> =
  Object.freeze({
    "720p60": {
      tier: "720p60",
      width: 1280,
      height: 720,
      fps: 60,
      defaultCodec: "h264",
      audioBitrateKbps: 128,
      timeoutMs: 10 * 60_000,
    },
    "1080p60": {
      tier: "1080p60",
      width: 1920,
      height: 1080,
      fps: 60,
      defaultCodec: "hevc",
      audioBitrateKbps: 320,
      timeoutMs: 20 * 60_000,
    },
    "1440p60": {
      tier: "1440p60",
      width: 2560,
      height: 1440,
      fps: 60,
      defaultCodec: "hevc",
      audioBitrateKbps: 320,
      timeoutMs: 35 * 60_000,
    },
    "2160p60": {
      tier: "2160p60",
      width: 3840,
      height: 2160,
      fps: 60,
      defaultCodec: "hevc",
      audioBitrateKbps: 320,
      timeoutMs: 60 * 60_000,
    },
  });

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export type ExecFileLike = (
  cmd: string,
  args: string[],
  options?: { timeout?: number },
) => Promise<ExecFileResult>;

const ALLOWED_CHILD_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "LP_NUM_THREADS",
  "SYSTEMROOT",
  "COMSPEC",
] as const;

export function buildSanitizedChildEnv(
  overrides: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      clean[key] = val;
    }
  }
  return { ...clean, ...overrides };
}

export function execFileAsync(
  cmd: string,
  args: string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<ExecFileResult> {
  const MAX_BUFFER_BYTES = 20 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const useDetached = process.platform !== "win32";
    const child = spawn(cmd, args, {
      windowsHide: true,
      detached: useDetached,
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ?? buildSanitizedChildEnv(),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let killReason: Error | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (sig: NodeJS.Signals): void => {
      try {
        if (useDetached && child.pid) {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const terminate = (reason: Error): void => {
      if (killReason) return;
      killReason = reason;
      killGroup("SIGTERM");
      sigkillTimer = setTimeout(() => {
        killGroup("SIGKILL");
      }, 3_000);
      sigkillTimer.unref?.();
    };

    const onAbort = (): void => {
      terminate(new Error(`Command "${cmd}" aborted.`));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (options.timeout !== undefined && options.timeout > 0) {
      timeoutTimer = setTimeout(() => {
        terminate(
          new Error(`Command "${cmd}" timed out after ${options.timeout}ms.`),
        );
      }, options.timeout);
      timeoutTimer.unref?.();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes <= MAX_BUFFER_BYTES) {
        stdoutChunks.push(chunk);
      } else {
        terminate(new Error(`Command "${cmd}" stdout exceeded maxBuffer.`));
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes <= MAX_BUFFER_BYTES) {
        stderrChunks.push(chunk);
      } else {
        terminate(new Error(`Command "${cmd}" stderr exceeded maxBuffer.`));
      }
    });

    const cleanup = (): void => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (sigkillTimer !== undefined) clearTimeout(sigkillTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (killReason) {
        const enriched = killReason as Error & { stdout?: string; stderr?: string };
        enriched.stdout = stdout;
        enriched.stderr = stderr;
        reject(enriched);
        return;
      }
      if (code !== 0) {
        const err = new Error(
          `Command failed (${code ?? signal ?? "unknown"}): ${cmd}`,
        ) as Error & { stdout?: string; stderr?: string; code?: number | null };
        err.code = code;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function roundSec(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function roundDb(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Computes the dynamic video bitrate (kbps) for a Discord-ready `720p60` H.264
 * public clip guaranteed to fit under `targetMaxBytes` (default 19 MiB = 19,922,944 B).
 * Uses `19,000,000` bytes safety budget for the default 19 MiB cap (accounting
 * for MP4 container muxing overhead and VBV variance).
 */
export function computePublicPreviewVideoBitrateKbps(
  durationSec: number,
  targetMaxBytes: number = CLIP_PUBLIC_PREVIEW_MAX_BYTES,
  audioBitrateKbps: number = 128,
): number {
  const safeDuration = Math.max(1, durationSec);
  const budgetBytes =
    targetMaxBytes === CLIP_PUBLIC_PREVIEW_MAX_BYTES
      ? 19_000_000
      : Math.floor(targetMaxBytes * 0.953);
  const totalBitsPerSec = (budgetBytes * 8) / safeDuration;
  const videoBitsPerSec = totalBitsPerSec - audioBitrateKbps * 1000;
  const videoKbps = Math.floor(videoBitsPerSec / 1000);
  return Math.min(8000, Math.max(400, videoKbps));
}

export interface LoudnessMeasurement {
  integratedLufs: number;
  truePeakDb: number | null;
  lra: number | null;
}

export interface NormalizationPlan {
  shouldNormalize: boolean;
  reason: "silent" | "gain" | "peak" | "within_tolerance";
  gainDb: number;
  rawGainDb: number;
  clamped: boolean;
  targetLufs: number;
  maxTruePeakDb: number;
  measuredLufs: number | null;
  measuredTruePeakDb: number | null;
  filter: string | null;
}

/**
 * Measures integrated loudness (LUFS) and true peak (dBFS) via FFmpeg's
 * `ebur128=peak=true` filter.
 */
export async function measureAudioLoudness(
  filePath: string,
  options: {
    ffmpegPath?: string;
    startOffsetSec?: number;
    durationSec?: number;
    execFile?: ExecFileLike;
  } = {},
): Promise<LoudnessMeasurement> {
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  const execFn = options.execFile ?? execFileAsync;
  const startOffsetSec = Math.max(0, options.startOffsetSec ?? 0);
  const nullSink = process.platform === "win32" ? "NUL" : "/dev/null";

  const args = [
    "-hide_banner",
    ...(startOffsetSec > 0.001 ? ["-ss", String(roundSec(startOffsetSec))] : []),
    "-i",
    filePath,
    ...(options.durationSec && options.durationSec > 0
      ? ["-t", String(roundSec(options.durationSec))]
      : []),
    "-af",
    "ebur128=peak=true:framelog=verbose",
    "-vn",
    "-sn",
    "-dn",
    "-f",
    "null",
    nullSink,
  ];

  const { stderr } = await execFn(ffmpeg, args, { timeout: 60_000 });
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
      `Unable to parse EBU R128 integrated loudness for "${filePath}".`,
    );
  }

  return {
    integratedLufs,
    truePeakDb: Number.isFinite(truePeakDb) ? truePeakDb : null,
    lra: Number.isFinite(lra) ? lra : null,
  };
}

/**
 * Computes a linear-gain + transparent lookahead-limiter normalization plan
 * targeting `-16 LUFS` / `-1.5 dBTP` (ported from `warfork-clip-automator`).
 */
export function computeNormalizationPlan(
  measurement: LoudnessMeasurement | null,
  options: {
    targetLufs?: number;
    truePeakDb?: number;
    toleranceDb?: number;
    maxGainDb?: number;
    minGainDb?: number;
  } = {},
): NormalizationPlan {
  const targetLufs = options.targetLufs ?? -16;
  const truePeakDb = options.truePeakDb ?? -1.5;
  const toleranceDb = Math.max(0, options.toleranceDb ?? 0.5);
  const maxGainDb = options.maxGainDb ?? 24;
  const minGainDb = options.minGainDb ?? -18;

  const measuredLufs =
    measurement && Number.isFinite(measurement.integratedLufs)
      ? measurement.integratedLufs
      : null;
  const measuredTruePeakDb =
    measurement &&
    measurement.truePeakDb !== null &&
    Number.isFinite(measurement.truePeakDb)
      ? measurement.truePeakDb
      : null;

  if (measuredLufs === null || measuredLufs <= -60) {
    return {
      shouldNormalize: false,
      reason: "silent",
      gainDb: 0,
      rawGainDb: 0,
      clamped: false,
      targetLufs,
      maxTruePeakDb: truePeakDb,
      measuredLufs,
      measuredTruePeakDb,
      filter: null,
    };
  }

  const rawGainDb = roundDb(targetLufs - measuredLufs);
  const gainDb = roundDb(Math.min(maxGainDb, Math.max(minGainDb, rawGainDb)));
  const clamped = Math.abs(gainDb - rawGainDb) > 0.005;
  const needsGain = Math.abs(gainDb) > toleranceDb;
  const needsPeakTrim =
    measuredTruePeakDb !== null && measuredTruePeakDb > truePeakDb + 0.75;
  const shouldNormalize = needsGain || needsPeakTrim;

  const limitLinear = Math.min(
    1,
    Math.max(0.0625, Number((10 ** (truePeakDb / 20)).toFixed(4))),
  );
  const filter = `volume=${gainDb}dB,aresample=192000,alimiter=limit=${limitLinear}:attack=5:release=50:level=false,aresample=48000`;

  return {
    shouldNormalize,
    reason: shouldNormalize ? (needsGain ? "gain" : "peak") : "within_tolerance",
    gainDb,
    rawGainDb,
    clamped,
    targetLufs,
    maxTruePeakDb: truePeakDb,
    measuredLufs,
    measuredTruePeakDb,
    filter,
  };
}

export interface VolumeDetectResult {
  meanVolumeDb: number | null;
  maxVolumeDb: number | null;
}

export function parseVolumeDetectStderr(stderr: string): VolumeDetectResult {
  const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/i);
  const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/i);
  const meanVolumeDb = meanMatch?.[1]
    ? Number.parseFloat(meanMatch[1])
    : Number.NaN;
  const maxVolumeDb = maxMatch?.[1]
    ? Number.parseFloat(maxMatch[1])
    : Number.NaN;
  return {
    meanVolumeDb: Number.isFinite(meanVolumeDb) ? meanVolumeDb : null,
    maxVolumeDb: Number.isFinite(maxVolumeDb) ? maxVolumeDb : null,
  };
}

export async function measureAudioMeanVolumeDb(
  filePath: string,
  options: { ffmpegPath?: string; execFile?: ExecFileLike } = {},
): Promise<VolumeDetectResult> {
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  const execFn = options.execFile ?? execFileAsync;
  const nullSink = process.platform === "win32" ? "NUL" : "/dev/null";
  const { stderr } = await execFn(
    ffmpeg,
    [
      "-hide_banner",
      "-i",
      filePath,
      "-af",
      "volumedetect",
      "-vn",
      "-sn",
      "-dn",
      "-f",
      "null",
      nullSink,
    ],
    { timeout: 60_000 },
  );
  return parseVolumeDetectStderr(stderr);
}

export interface MediaProbeSummary {
  durationSec: number;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  videoCodecTag: string | null;
  audioCodec: string | null;
  hasVideo: boolean;
  hasAudio: boolean;
  sizeBytes: number;
}

export async function probeMediaFile(
  filePath: string,
  options: { ffprobePath?: string; execFile?: ExecFileLike } = {},
): Promise<MediaProbeSummary> {
  const ffprobe = options.ffprobePath ?? "ffprobe";
  const execFn = options.execFile ?? execFileAsync;
  const { stdout } = await execFn(
    ffprobe,
    [
      "-v",
      "error",
      "-show_format",
      "-show_streams",
      "-of",
      "json",
      filePath,
    ],
    { timeout: 30_000 },
  );

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; size?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      codec_tag_string?: string;
      width?: number;
      height?: number;
    }>;
  };

  const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
  const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");
  const durationSec = Number.parseFloat(parsed.format?.duration ?? "0");
  const fileStat = existsSync(filePath) ? await stat(filePath) : null;
  const sizeBytes =
    fileStat?.size ?? Number.parseInt(parsed.format?.size ?? "0", 10);

  return {
    durationSec: Number.isFinite(durationSec) ? roundSec(durationSec) : 0,
    width: typeof videoStream?.width === "number" ? videoStream.width : null,
    height: typeof videoStream?.height === "number" ? videoStream.height : null,
    videoCodec: videoStream?.codec_name ?? null,
    videoCodecTag: videoStream?.codec_tag_string ?? null,
    audioCodec: audioStream?.codec_name ?? null,
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
  };
}

export interface EncodeArgsInput {
  videoInputPattern: string;
  fps: number;
  inputFps?: number;
  outputFps?: number;
  startNumber?: number;
  audioPath: string;
  actualLeadInSec: number;
  audioLeadInSec?: number;
  clipDurationSec: number;
  audioFilter: string | null;
  outputPath: string;
  passLogPrefix?: string;
  videoBitrateKbps?: number;
  audioBitrateKbps?: number;
  tier?: ClipRenderTier;
}

export function buildH264TwoPassArgs(input: EncodeArgsInput): {
  pass1: string[];
  pass2: string[];
} {
  const nullSink = process.platform === "win32" ? "NUL" : "/dev/null";
  const videoLeadIn = roundSec(Math.max(0, input.actualLeadInSec));
  const audioLeadIn = roundSec(
    Math.max(0, input.audioLeadInSec ?? input.actualLeadInSec),
  );
  const dur = roundSec(Math.max(0.5, input.clipDurationSec));
  const inFps = input.inputFps ?? input.fps;
  const outFps = input.outputFps ?? input.fps;
  const startNum = input.startNumber ?? 0;
  const vBitrate = input.videoBitrateKbps ?? 4000;
  const maxRate = Math.min(10_000, Math.round(vBitrate * 1.4));
  const aBitrate = input.audioBitrateKbps ?? 128;
  const passLog = input.passLogPrefix ?? `${input.outputPath}.x264pass`;

  const videoInput = [
    "-y",
    "-hide_banner",
    ...(videoLeadIn > 0.001 ? ["-ss", String(videoLeadIn)] : []),
    "-framerate",
    String(inFps),
    ...(startNum > 0 ? ["-start_number", String(startNum)] : []),
    "-i",
    input.videoInputPattern,
  ];

  const pass1 = [
    ...videoInput,
    "-t",
    String(dur),
    "-map",
    "0:v:0",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    "-r",
    String(outFps),
    "-preset",
    "medium",
    "-b:v",
    `${vBitrate}k`,
    "-maxrate",
    `${maxRate}k`,
    "-bufsize",
    `${maxRate * 2}k`,
    "-pix_fmt",
    "yuv420p",
    "-pass",
    "1",
    "-passlogfile",
    passLog,
    "-an",
    "-f",
    "null",
    nullSink,
  ];

  const pass2 = [
    ...videoInput,
    ...(audioLeadIn > 0.001 ? ["-ss", String(audioLeadIn)] : []),
    "-i",
    input.audioPath,
    "-t",
    String(dur),
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    "-r",
    String(outFps),
    "-preset",
    "medium",
    "-b:v",
    `${vBitrate}k`,
    "-maxrate",
    `${maxRate}k`,
    "-bufsize",
    `${maxRate * 2}k`,
    "-pix_fmt",
    "yuv420p",
    "-pass",
    "2",
    "-passlogfile",
    passLog,
    ...(input.audioFilter ? ["-af", input.audioFilter] : []),
    "-c:a",
    "aac",
    "-b:a",
    `${aBitrate}k`,
    "-movflags",
    "+faststart",
    input.outputPath,
  ];

  return { pass1, pass2 };
}

export function buildHevcEncodeArgs(input: EncodeArgsInput): string[] {
  const videoLeadIn = roundSec(Math.max(0, input.actualLeadInSec));
  const audioLeadIn = roundSec(
    Math.max(0, input.audioLeadInSec ?? input.actualLeadInSec),
  );
  const dur = roundSec(Math.max(0.5, input.clipDurationSec));
  const inFps = input.inputFps ?? input.fps;
  const outFps = input.outputFps ?? input.fps;
  const startNum = input.startNumber ?? 0;
  const aBitrate = input.audioBitrateKbps ?? 320;
  const frameThreads = input.tier === "2160p60" ? 1 : 2;

  return [
    "-y",
    "-hide_banner",
    ...(videoLeadIn > 0.001 ? ["-ss", String(videoLeadIn)] : []),
    "-framerate",
    String(inFps),
    ...(startNum > 0 ? ["-start_number", String(startNum)] : []),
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
    "-c:v",
    "libx265",
    "-threads",
    "2",
    "-x265-params",
    `pools=2:frame-threads=${frameThreads}`,
    "-r",
    String(outFps),
    "-preset",
    "fast",
    "-crf",
    "20",
    "-pix_fmt",
    "yuv420p",
    "-tag:v",
    "hvc1",
    ...(input.audioFilter ? ["-af", input.audioFilter] : []),
    "-c:a",
    "aac",
    "-b:a",
    `${aBitrate}k`,
    "-movflags",
    "+faststart",
    input.outputPath,
  ];
}

export interface EncodeCapturedClipInput {
  videoInputPattern: string;
  inputFps?: number;
  startNumber?: number;
  audioPath: string;
  tier: ClipRenderTier;
  codec: ClipCodec;
  targetMaxBytes: number | null;
  actualLeadInSec: number;
  audioLeadInSec?: number;
  clipDurationSec: number;
  outputVideoPath: string;
  outputThumbnailPath?: string | null;
  thumbnailSeekSec?: number;
  scratchDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  deadlineMs?: number;
  logger?: Logger;
  execFile?: ExecFileLike;
}

export interface EncodeCapturedClipResult {
  outputVideoPath: string;
  videoSizeBytes: number;
  outputThumbnailPath: string | null;
  loudnessPlan: NormalizationPlan | null;
  probe: MediaProbeSummary;
}

export async function extractPosterThumbnail(
  videoPath: string,
  outWebpPath: string,
  seekSec: number,
  options: { ffmpegPath?: string; execFile?: ExecFileLike } = {},
): Promise<void> {
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  const execFn = options.execFile ?? execFileAsync;
  const safeSeek = roundSec(Math.max(0, seekSec));
  await execFn(
    ffmpeg,
    [
      "-y",
      "-hide_banner",
      "-ss",
      String(safeSeek),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-vf",
      "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
      "-c:v",
      "libwebp",
      "-quality",
      "82",
      outWebpPath,
    ],
    { timeout: 60_000 },
  );
}

/**
 * Muxes captured `demoavi` frames + WAV game audio, trims `actualLeadInSec`,
 * clamps to `clipDurationSec`, normalizes audio to `-16 LUFS` / `-1.5 dBTP`,
 * encodes either 2-pass `libx264` (`<= 19 MB` for `720p60`) or `libx265`
 * (`hvc1`), and optionally extracts a `1280×720` WebP poster thumbnail.
 */
export async function encodeCapturedClip(
  input: EncodeCapturedClipInput,
): Promise<EncodeCapturedClipResult> {
  const spec = RENDER_TIER_SPECS[input.tier];
  const ffmpeg = input.ffmpegPath ?? "ffmpeg";
  const ffprobe = input.ffprobePath ?? "ffprobe";
  const execFn = input.execFile ?? execFileAsync;
  const logger = input.logger ?? defaultLogger;
  const remainingTimeoutMs = (): number => {
    if (input.deadlineMs === undefined) {
      return spec.timeoutMs;
    }
    const rem = input.deadlineMs - Date.now();
    if (rem <= 5_000) {
      throw new Error(
        `Clip render job exceeded ${Math.round(spec.timeoutMs / 1000)}s tier watchdog deadline during encoding.`,
      );
    }
    return rem;
  };

  let loudnessPlan: NormalizationPlan | null = null;
  try {
    const measurement = await measureAudioLoudness(input.audioPath, {
      ffmpegPath: ffmpeg,
      startOffsetSec: input.audioLeadInSec ?? input.actualLeadInSec,
      durationSec: input.clipDurationSec,
      execFile: execFn,
    });
    loudnessPlan = computeNormalizationPlan(measurement);
    if (loudnessPlan.reason === "silent") {
      throw new Error(
        `Captured audio track is completely silent (${measurement.integratedLufs} LUFS); aborting encode before video pass.`,
      );
    }
  } catch (err: unknown) {
    if (
      err instanceof Error &&
      err.message.includes("completely silent")
    ) {
      throw err;
    }
    logger.warn("clip_loudness_measure_failed", {
      audioPath: input.audioPath,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const audioFilter =
    loudnessPlan && loudnessPlan.shouldNormalize ? loudnessPlan.filter : null;

  if (input.codec === "h264") {
    const maxBytes = input.targetMaxBytes ?? CLIP_PUBLIC_PREVIEW_MAX_BYTES;
    let videoBitrateKbps = computePublicPreviewVideoBitrateKbps(
      input.clipDurationSec,
      maxBytes,
      spec.audioBitrateKbps,
    );

    const runTwoPass = async (kbps: number): Promise<number> => {
      const { pass1, pass2 } = buildH264TwoPassArgs({
        videoInputPattern: input.videoInputPattern,
        fps: spec.fps,
        inputFps: input.inputFps ?? spec.fps,
        outputFps: spec.fps,
        startNumber: input.startNumber,
        audioPath: input.audioPath,
        actualLeadInSec: input.actualLeadInSec,
        audioLeadInSec: input.audioLeadInSec,
        clipDurationSec: input.clipDurationSec,
        audioFilter,
        outputPath: input.outputVideoPath,
        passLogPrefix: join(input.scratchDir, "x264pass"),
        videoBitrateKbps: kbps,
        audioBitrateKbps: spec.audioBitrateKbps,
        tier: input.tier,
      });
      await execFn(ffmpeg, pass1, { timeout: remainingTimeoutMs() });
      await execFn(ffmpeg, pass2, { timeout: remainingTimeoutMs() });
      const st = await stat(input.outputVideoPath);
      return st.size;
    };

    let currentSizeBytes = await runTwoPass(videoBitrateKbps);
    for (let retry = 0; retry < 2 && currentSizeBytes > maxBytes; retry++) {
      const ratio = (maxBytes / Math.max(1, currentSizeBytes)) * 0.94;
      videoBitrateKbps = Math.max(
        400,
        Math.min(
          Math.floor(videoBitrateKbps * 0.88),
          Math.floor(videoBitrateKbps * ratio),
        ),
      );
      currentSizeBytes = await runTwoPass(videoBitrateKbps);
    }
    if (currentSizeBytes > maxBytes) {
      throw new Error(
        `Encoded H.264 clip (${currentSizeBytes} bytes) still exceeds target ceiling (${maxBytes} bytes) after bitrate retries.`,
      );
    }
  } else {
    const args = buildHevcEncodeArgs({
      videoInputPattern: input.videoInputPattern,
      fps: spec.fps,
      inputFps: input.inputFps ?? spec.fps,
      outputFps: spec.fps,
      startNumber: input.startNumber,
      audioPath: input.audioPath,
      actualLeadInSec: input.actualLeadInSec,
      audioLeadInSec: input.audioLeadInSec,
      clipDurationSec: input.clipDurationSec,
      audioFilter,
      outputPath: input.outputVideoPath,
      audioBitrateKbps: spec.audioBitrateKbps,
      tier: input.tier,
    });
    await execFn(ffmpeg, args, { timeout: remainingTimeoutMs() });
  }

  const probe = await probeMediaFile(input.outputVideoPath, {
    ffprobePath: ffprobe,
    execFile: execFn,
  });

  if (!probe.hasVideo || !probe.hasAudio || probe.durationSec < 0.2) {
    throw new Error(
      `Encoded video "${input.outputVideoPath}" is invalid (hasVideo=${probe.hasVideo}, hasAudio=${probe.hasAudio}, duration=${probe.durationSec}s).`,
    );
  }

  if (loudnessPlan?.reason === "silent") {
    throw new Error(
      `Encoded clip "${input.outputVideoPath}" has silent game audio (measuredLufs=${loudnessPlan.measuredLufs}).`,
    );
  }

  let outputThumbnailPath: string | null = null;
  if (input.outputThumbnailPath) {
    const seekSec =
      input.thumbnailSeekSec !== undefined
        ? Math.min(Math.max(0, input.thumbnailSeekSec), Math.max(0, probe.durationSec - 0.1))
        : probe.durationSec / 2;
    await extractPosterThumbnail(
      input.outputVideoPath,
      input.outputThumbnailPath,
      seekSec,
      { ffmpegPath: ffmpeg, execFile: execFn },
    );
    outputThumbnailPath = input.outputThumbnailPath;
  }

  return {
    outputVideoPath: input.outputVideoPath,
    videoSizeBytes: probe.sizeBytes,
    outputThumbnailPath,
    loudnessPlan,
    probe,
  };
}
