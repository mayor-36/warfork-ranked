import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  CLIP_PUBLIC_PREVIEW_MAX_BYTES,
  CLIP_RENDER_TIERS,
  DEFAULT_CLIP_RENDER_PRESET_CFG,
  parseDemoEvents,
  type ClipRenderTier,
} from "@warfork-ranked/shared";
import { syncPersistentAssetsFromR2 } from "./assets.js";
import {
  buildSanitizedChildEnv,
  encodeCapturedClip,
  execFileAsync,
  measureAudioLoudness,
  measureAudioMeanVolumeDb,
  RENDER_TIER_SPECS,
} from "./encoder.js";
import {
  isMainModule,
  loadWorkspaceEnv,
  parseClipRendererEnv,
} from "./env.js";
import { createJsonLogger, serializeError } from "./logger.js";
import { createClipR2Client } from "./r2.js";
import {
  buildSoftwareGlEnv,
  captureHeadlessClip,
  LAVAPIPE_ICD_PATH,
  PATCHED_SND_OPENAL_PATH,
} from "./warforkHeadless.js";

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

async function checkBinary(name: string, args: string[]): Promise<CheckResult> {
  try {
    const { stdout, stderr } = await execFileAsync(name, args, { timeout: 5000 });
    const firstLine =
      (stdout || stderr).split(/\r?\n/).find((l) => l.trim().length > 0) ?? "ok";
    return { name: `bin:${name}`, ok: true, detail: firstLine.trim().slice(0, 120) };
  } catch (err: unknown) {
    return {
      name: `bin:${name}`,
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runPreflightChecks(
  warforkClientDir: string,
  clipAssetsDir: string,
  clipScratchDir: string,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  results.push(await checkBinary("Xvfb", ["-help"]));
  results.push(await checkBinary("xdotool", ["--version"]));
  results.push(await checkBinary("pulseaudio", ["--version"]));
  results.push(await checkBinary("pactl", ["--version"]));
  results.push(await checkBinary("ffmpeg", ["-version"]));
  results.push(await checkBinary("ffprobe", ["-version"]));

  // Check Mesa Zink + Lavapipe (or llvmpipe fallback) OpenGL via xvfb-run / glxinfo
  try {
    const expectZink = existsSync(LAVAPIPE_ICD_PATH);
    const { stdout } = await execFileAsync(
      "sh",
      [
        "-c",
        "xvfb-run -a -s '-screen 0 640x480x24 +extension GLX' glxinfo -B 2>/dev/null | grep -i -E 'OpenGL renderer|OpenGL version' || true",
      ],
      {
        timeout: 10_000,
        env: buildSanitizedChildEnv({
          ...buildSoftwareGlEnv(),
          MESA_SHADER_CACHE_DISABLE: "true",
        }),
      },
    );
    const trimmed = stdout.trim();
    const isMesaSoftware = /llvmpipe|mesa/i.test(trimmed);
    const isZinkActive = !expectZink || /zink/i.test(trimmed);
    results.push({
      name: "gl:llvmpipe",
      ok: trimmed.length > 0 && isMesaSoftware && isZinkActive,
      detail:
        trimmed ||
        "glxinfo returned no Mesa/llvmpipe renderer (check mesa-utils / Xvfb)",
    });
  } catch (err: unknown) {
    results.push({
      name: "gl:llvmpipe",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const wfBin = join(warforkClientDir, "warfork.x86_64");
  const hasWfBin = existsSync(wfBin);
  results.push({
    name: "client:warfork.x86_64",
    ok: hasWfBin,
    detail: hasWfBin ? wfBin : `Missing ${wfBin}`,
  });

  if (hasWfBin) {
    try {
      const { stdout } = await execFileAsync("ldd", [wfBin], { timeout: 5000 });
      const missing = stdout
        .split(/\r?\n/)
        .filter((l) => l.includes("not found"))
        .map((l) => l.trim());
      results.push({
        name: "client:ldd_deps",
        ok: missing.length === 0,
        detail:
          missing.length === 0
            ? "all shared libraries resolved"
            : `missing libs: ${missing.join(", ")}`,
      });
    } catch (err: unknown) {
      results.push({
        name: "client:ldd_deps",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const basewfDir = join(warforkClientDir, "basewf");
  const dataPk3s = existsSync(basewfDir)
    ? readdirSync(basewfDir).filter((f) => /^data0_.*\.pk3$/i.test(f))
    : [];
  results.push({
    name: "client:basewf_pk3s",
    ok: dataPk3s.length > 0,
    detail:
      dataPk3s.length > 0
        ? `${dataPk3s.length} stock data0_*.pk3 found`
        : `No data0_*.pk3 found in ${basewfDir}`,
  });

  const hasOpenAl = existsSync(
    join(warforkClientDir, "libs", "libsnd_openal_x86_64.so"),
  );
  const hasOpenAlLoopback = existsSync(PATCHED_SND_OPENAL_PATH);
  const hasSndQf = existsSync(
    join(warforkClientDir, "libs", "libsnd_qf_x86_64.so"),
  );
  results.push({
    name: "client:sound_libs",
    ok: hasOpenAl || hasSndQf,
    detail: `openal=${hasOpenAl}, openalLoopback=${hasOpenAlLoopback}, snd_qf=${hasSndQf} (audioMode=${hasOpenAlLoopback || hasSndQf ? "native_or_pulse" : "pulseaudio_null_sink"})`,
  });

  for (const [label, dir] of [
    ["dir:clipAssetsDir", clipAssetsDir],
    ["dir:clipScratchDir", clipScratchDir],
  ] as const) {
    try {
      await mkdir(dir, { recursive: true });
      accessSync(dir, constants.W_OK | constants.R_OK);
      results.push({ name: label, ok: true, detail: `writable: ${dir}` });
    } catch (err: unknown) {
      results.push({
        name: label,
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

async function runLiveSmokeTest(
  demoPath: string,
  options: {
    tiers: ClipRenderTier[];
    startSec?: number;
    endSec?: number;
    povName?: string;
    keepScratch?: boolean;
  },
): Promise<void> {
  loadWorkspaceEnv();
  const env = parseClipRendererEnv();
  const logger = createJsonLogger({ service: "warfork-clip-renderer-doctor" });

  if (!existsSync(demoPath)) {
    throw new Error(`Sample demo not found: ${demoPath}`);
  }

  const parsed = parseDemoEvents(demoPath);
  const players = Object.values(parsed.players).sort(
    (a, b) => a.entNum - b.entNum,
  );
  const targetIdx = options.povName
    ? players.findIndex(
        (p) => p.cleanName.toLowerCase() === options.povName!.toLowerCase(),
      )
    : 0;
  const povStepOffset = targetIdx >= 0 ? targetIdx : 0;
  const targetPlayer = players[povStepOffset];
  const povCleanName = options.povName ?? targetPlayer?.cleanName ?? "";

  const duration = Math.max(
    10,
    parsed.header?.duration ?? parsed.lastDemoSec ?? 30,
  );
  const fightStart = parsed.fightStartSec ?? 5;
  const firstKill = parsed.events.find((e) => e.type !== "award");

  const startSec =
    options.startSec ??
    Math.max(fightStart, (firstKill?.demoSec ?? fightStart + 10) - 4);
  const endSec =
    options.endSec ?? Math.min(duration, startSec + 8);

  logger.info("doctor_live_demo_parsed", {
    demoPath,
    map: parsed.header?.mapname ?? "unknown",
    duration,
    multipov: parsed.header?.multipov ?? false,
    povCleanName,
    startSec,
    endSec,
    tiers: options.tiers,
  });

  const smokeScratch = join(env.clipScratchDir, `doctor_live_${Date.now()}`);
  await mkdir(smokeScratch, { recursive: true });

  try {
    for (const tier of options.tiers) {
      const tierDir = join(smokeScratch, tier);
      await mkdir(tierDir, { recursive: true });
      const codec = tier === "720p60" ? "h264" : "hevc";

      const captureStartMs = Date.now();
      const capture = await captureHeadlessClip({
        demoFilePath: demoPath,
        povCleanName,
        povStepOffset,
        startSec,
        endSec,
        tier,
        presetCfg: DEFAULT_CLIP_RENDER_PRESET_CFG,
        warforkClientDir: env.warforkClientDir,
        clipAssetsDir: env.clipAssetsDir,
        scratchDir: tierDir,
        xvfbDisplay: env.xvfbDisplay,
        ffmpegPath: env.ffmpegPath,
        logger,
      });
      const captureElapsedSec =
        Math.round(((Date.now() - captureStartMs) / 1000) * 100) / 100;

      let rawWavCodec: string | null = null;
      let rawWavSampleRate: number | null = null;
      let rawWavChannels: number | null = null;
      let rawWavDurationSec: number | null = null;
      let rawWavMeanVolumeDb: number | null = null;
      let rawWavMaxVolumeDb: number | null = null;
      try {
        const { stdout: wavProbeOut } = await execFileAsync(
          env.ffprobePath,
          [
            "-v",
            "error",
            "-show_format",
            "-show_streams",
            "-of",
            "json",
            capture.audioPath,
          ],
          { timeout: 30_000 },
        );
        const parsedWav = JSON.parse(wavProbeOut) as {
          format?: { duration?: string };
          streams?: Array<{
            codec_type?: string;
            codec_name?: string;
            sample_rate?: string;
            channels?: number;
            duration?: string;
          }>;
        };
        const aStream = parsedWav.streams?.find((s) => s.codec_type === "audio");
        rawWavCodec = aStream?.codec_name ?? null;
        const parsedRate = Number.parseInt(aStream?.sample_rate ?? "", 10);
        rawWavSampleRate = Number.isFinite(parsedRate) ? parsedRate : null;
        rawWavChannels =
          typeof aStream?.channels === "number" ? aStream.channels : null;
        const parsedDur = Number.parseFloat(
          aStream?.duration ?? parsedWav.format?.duration ?? "",
        );
        rawWavDurationSec = Number.isFinite(parsedDur)
          ? Math.round(parsedDur * 10000) / 10000
          : null;
      } catch {
        // leave null if raw audio probe fails
      }

      const rawWavVol = await measureAudioMeanVolumeDb(capture.audioPath, {
        ffmpegPath: env.ffmpegPath,
      }).catch(() => ({ meanVolumeDb: null, maxVolumeDb: null }));
      rawWavMeanVolumeDb = rawWavVol.meanVolumeDb;
      rawWavMaxVolumeDb = rawWavVol.maxVolumeDb;

      const expectedVideoDurationSec =
        Math.round((capture.frameCount / capture.captureFps) * 10000) / 10000;
      const avDurationDeltaMs =
        rawWavDurationSec !== null
          ? Math.round(
              Math.abs(
                rawWavDurationSec - capture.frameCount / capture.captureFps,
              ) *
                1000 *
                100,
            ) / 100
          : null;

      const outVideo = join(tierDir, `smoke_${tier}.mp4`);
      const outThumb =
        tier === "720p60" ? join(tierDir, "smoke_poster.webp") : null;

      const encodeStartMs = Date.now();
      const encoded = await encodeCapturedClip({
        videoInputPattern: capture.videoInputPattern,
        inputFps: capture.captureFps,
        startNumber: capture.firstFrameNumber,
        audioPath: capture.audioPath,
        tier,
        codec,
        targetMaxBytes:
          tier === "720p60" ? CLIP_PUBLIC_PREVIEW_MAX_BYTES : null,
        actualLeadInSec: capture.actualLeadInSec,
        audioLeadInSec: capture.audioLeadInSec,
        clipDurationSec: capture.clipDurationSec,
        outputVideoPath: outVideo,
        outputThumbnailPath: outThumb,
        scratchDir: tierDir,
        ffmpegPath: env.ffmpegPath,
        ffprobePath: env.ffprobePath,
      });
      const encodeElapsedSec =
        Math.round(((Date.now() - encodeStartMs) / 1000) * 100) / 100;

      const vol = await measureAudioMeanVolumeDb(outVideo, {
        ffmpegPath: env.ffmpegPath,
      });
      const loudness = await measureAudioLoudness(outVideo, {
        ffmpegPath: env.ffmpegPath,
      }).catch(() => null);

      const tierSpec = RENDER_TIER_SPECS[tier];
      const audioOk =
        vol.meanVolumeDb !== null && vol.meanVolumeDb > -60;
      const sizeOk =
        tier !== "720p60" ||
        encoded.videoSizeBytes <= CLIP_PUBLIC_PREVIEW_MAX_BYTES;
      const thumbOk =
        outThumb === null || existsSync(outThumb);
      const dimsOk =
        encoded.probe.width === tierSpec.width &&
        encoded.probe.height === tierSpec.height;
      const codecOk =
        codec === "h264"
          ? encoded.probe.videoCodec === "h264"
          : encoded.probe.videoCodec === "hevc" &&
            encoded.probe.videoCodecTag === "hvc1";

      logger.info("doctor_live_tier_result", {
        tier,
        codec: encoded.probe.videoCodec,
        codecTag: encoded.probe.videoCodecTag,
        width: encoded.probe.width,
        height: encoded.probe.height,
        dimsOk,
        codecOk,
        durationSec: encoded.probe.durationSec,
        sizeBytes: encoded.videoSizeBytes,
        sizeOk,
        captureFps: capture.captureFps,
        frameCount: capture.frameCount,
        expectedVideoDurationSec,
        rawWavCodec,
        rawWavSampleRate,
        rawWavChannels,
        rawWavDurationSec,
        rawWavMeanVolumeDb,
        rawWavMaxVolumeDb,
        avDurationDeltaMs,
        captureElapsedSec,
        encodeElapsedSec,
        audioStrategy: capture.audioStrategy,
        meanVolumeDb: vol.meanVolumeDb,
        integratedLufs: loudness?.integratedLufs ?? null,
        audioOk,
        thumbOk,
        ...(options.keepScratch ? { scratchDir: tierDir } : {}),
      });

      if (!encoded.probe.hasVideo || !encoded.probe.hasAudio) {
        throw new Error(
          `Tier ${tier} output missing video or audio stream (hasVideo=${encoded.probe.hasVideo}, hasAudio=${encoded.probe.hasAudio}).`,
        );
      }
      if (!dimsOk || !codecOk) {
        throw new Error(
          `Tier ${tier} output stream mismatch (got ${encoded.probe.width}x${encoded.probe.height} ${encoded.probe.videoCodec}/${encoded.probe.videoCodecTag}).`,
        );
      }
      if (!sizeOk) {
        throw new Error(
          `Tier ${tier} size ${encoded.videoSizeBytes} exceeded 19 MiB cap.`,
        );
      }
      if (!audioOk) {
        throw new Error(
          `Tier ${tier} game audio is silent (mean_volume=${vol.meanVolumeDb} dB <= -60 dB).`,
        );
      }
      if (!thumbOk) {
        throw new Error(`Tier ${tier} WebP poster thumbnail missing.`);
      }
    }
  } finally {
    if (options.keepScratch) {
      logger.info("doctor_live_scratch_kept", { scratchDir: smokeScratch });
    } else {
      await rm(smokeScratch, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseClipRendererEnv();
  const argv = process.argv.slice(2);

  if (argv[0] === "sync-assets") {
    const logger = createJsonLogger({ service: "warfork-clip-renderer-assets" });
    const r2Client = createClipR2Client(env, { logger });
    const result = await syncPersistentAssetsFromR2(r2Client, {
      clientBasewfDir: join(env.warforkClientDir, "basewf"),
      assetsBasewfDir: env.clipAssetsDir,
      logger,
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }

  const checks = await runPreflightChecks(
    env.warforkClientDir,
    env.clipAssetsDir,
    env.clipScratchDir,
  );
  const allOk = checks.every((c) => c.ok);
  console.log(JSON.stringify({ preflightOk: allOk, checks }, null, 2));
  if (!allOk) {
    process.exit(1);
  }

  const liveIdx = argv.indexOf("--live");
  if (liveIdx >= 0) {
    const demoPath = argv[liveIdx + 1];
    if (!demoPath) {
      throw new Error("Usage: doctor --live <sample.wfdz22> [--all-tiers] [--tier=720p60]");
    }
    const allTiers = argv.includes("--all-tiers");
    const rawTierArg = argv.find((a) => a.startsWith("--tier="))?.split("=")[1];
    if (
      rawTierArg !== undefined &&
      !(CLIP_RENDER_TIERS as readonly string[]).includes(rawTierArg)
    ) {
      throw new Error(
        `Invalid --tier="${rawTierArg}". Expected one of: ${CLIP_RENDER_TIERS.join(", ")}.`,
      );
    }
    const tierArg = rawTierArg as ClipRenderTier | undefined;
    const startArg = argv.find((a) => a.startsWith("--start="))?.split("=")[1];
    const endArg = argv.find((a) => a.startsWith("--end="))?.split("=")[1];
    const povArg = argv.find((a) => a.startsWith("--pov="))?.split("=")[1];
    const keepScratch = argv.includes("--keep-scratch");

    const startSec = startArg !== undefined ? Number(startArg) : undefined;
    const endSec = endArg !== undefined ? Number(endArg) : undefined;
    if (startSec !== undefined && (!Number.isFinite(startSec) || startSec < 0)) {
      throw new Error(`Invalid --start="${startArg}".`);
    }
    if (endSec !== undefined && (!Number.isFinite(endSec) || endSec <= 0)) {
      throw new Error(`Invalid --end="${endArg}".`);
    }
    if (startSec !== undefined && endSec !== undefined && endSec <= startSec) {
      throw new Error(`--end (${endSec}) must be greater than --start (${startSec}).`);
    }

    const tiers: ClipRenderTier[] = allTiers
      ? ["720p60", "1080p60"]
      : [tierArg ?? "720p60"];

    await runLiveSmokeTest(demoPath, {
      tiers,
      startSec,
      endSec,
      povName: povArg,
      keepScratch,
    });
    console.log(JSON.stringify({ liveSmokeTestOk: true, tiers }, null, 2));
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(JSON.stringify({ ok: false, error: serializeError(err) }, null, 2));
    process.exit(1);
  });
}
