import { describe, expect, it } from "vitest";
import { CLIP_PUBLIC_PREVIEW_MAX_BYTES } from "@warfork-ranked/shared";
import {
  buildH264TwoPassArgs,
  buildHevcEncodeArgs,
  computeNormalizationPlan,
  computePublicPreviewVideoBitrateKbps,
  parseVolumeDetectStderr,
  RENDER_TIER_SPECS,
} from "../src/encoder.js";

describe("computePublicPreviewVideoBitrateKbps", () => {
  it("caps short clips at 8000 kbps and scales longer clips to guarantee <= 19 MiB", () => {
    // 10s clip: (19_000_000 * 8 / 10 - 128_000) / 1000 = 15072 -> capped at 8000
    expect(computePublicPreviewVideoBitrateKbps(10)).toBe(8000);

    // 30s clip: (19_000_000 * 8 / 30 - 128_000) / 1000 = 4938
    const kbps30 = computePublicPreviewVideoBitrateKbps(30);
    expect(kbps30).toBe(4938);
    const estBytes30 = ((kbps30 + 128) * 1000 * 30) / 8;
    expect(estBytes30).toBeLessThanOrEqual(CLIP_PUBLIC_PREVIEW_MAX_BYTES);

    // 60s max clip: (19_000_000 * 8 / 60 - 128_000) / 1000 = 2405
    const kbps60 = computePublicPreviewVideoBitrateKbps(60);
    expect(kbps60).toBe(2405);
    const estBytes60 = ((kbps60 + 128) * 1000 * 60) / 8;
    expect(estBytes60).toBeLessThanOrEqual(CLIP_PUBLIC_PREVIEW_MAX_BYTES);
  });
});

describe("buildH264TwoPassArgs & buildHevcEncodeArgs", () => {
  it("includes exact lead-in trim (-ss), duration clamp (-t), adjusted inputFps/start_number, 2-pass libx264, and audio filter", () => {
    const { pass1, pass2 } = buildH264TwoPassArgs({
      videoInputPattern: "/tmp/avi/%06d.jpg",
      fps: 60,
      inputFps: 62.5,
      outputFps: 60,
      startNumber: 1,
      audioPath: "/tmp/audio.wav",
      actualLeadInSec: 2,
      audioLeadInSec: 2.35,
      clipDurationSec: 18.5,
      audioFilter: "volume=4.5dB,aresample=192000,alimiter=limit=0.8414:attack=5:release=50:level=false,aresample=48000",
      outputPath: "/tmp/out.mp4",
      passLogPrefix: "/tmp/x264pass",
      videoBitrateKbps: 4938,
      audioBitrateKbps: 128,
    });

    expect(pass1[pass1.indexOf("-framerate") + 1]).toBe("62.5");
    expect(pass1[pass1.indexOf("-start_number") + 1]).toBe("1");
    expect(pass1[pass1.indexOf("-r") + 1]).toBe("60");
    expect(pass1).toContain("-ss");
    expect(pass1[pass1.indexOf("-ss") + 1]).toBe("2");
    expect(pass1).not.toContain("/tmp/audio.wav");
    expect(pass1).toContain("-threads");
    expect(pass1[pass1.indexOf("-threads") + 1]).toBe("2");
    expect(pass1).toContain("-t");
    expect(pass1[pass1.indexOf("-t") + 1]).toBe("18.5");
    expect(pass1).toContain("libx264");
    expect(pass1).toContain("-an");

    expect(pass2[pass2.lastIndexOf("-ss") + 1]).toBe("2.35");
    expect(pass2).toContain("-b:v");
    expect(pass2[pass2.indexOf("-b:v") + 1]).toBe("4938k");
    expect(pass2).toContain("-movflags");
    expect(pass2).toContain("+faststart");
    expect(pass2).toContain("-af");
    expect(pass2[pass2.indexOf("-b:a") + 1]).toBe("128k");
  });

  it("builds HEVC libx265 args with hvc1 tag and 320k AAC audio", () => {
    const args = buildHevcEncodeArgs({
      videoInputPattern: "/tmp/avi/%06d.jpg",
      fps: 60,
      audioPath: "/tmp/audio.wav",
      actualLeadInSec: 2,
      clipDurationSec: 12,
      audioFilter: null,
      outputPath: "/tmp/export.mp4",
      audioBitrateKbps: 320,
    });

    expect(args).toContain("libx265");
    expect(args).toContain("-x265-params");
    expect(args).toContain("-tag:v");
    expect(args[args.indexOf("-tag:v") + 1]).toBe("hvc1");
    expect(args).toContain("-crf");
    expect(args[args.indexOf("-crf") + 1]).toBe("20");
    expect(args[args.indexOf("-b:a") + 1]).toBe("320k");
    expect(args).not.toContain("-af");
  });

  it("defines expected tier resolutions and watchdog timeouts", () => {
    expect(RENDER_TIER_SPECS["720p60"]).toMatchObject({
      width: 1280,
      height: 720,
      timeoutMs: 10 * 60_000,
    });
    expect(RENDER_TIER_SPECS["2160p60"]).toMatchObject({
      width: 3840,
      height: 2160,
      timeoutMs: 60 * 60_000,
    });
  });
});

describe("computeNormalizationPlan & parseVolumeDetectStderr", () => {
  it("computes -16 LUFS gain + true-peak limiter filter and skips silent audio", () => {
    const plan = computeNormalizationPlan({
      integratedLufs: -24.2,
      truePeakDb: -3.1,
      lra: 5.2,
    });
    expect(plan.shouldNormalize).toBe(true);
    expect(plan.gainDb).toBe(8.2);
    expect(plan.filter).toContain("volume=8.2dB");
    expect(plan.filter).toContain("alimiter=limit=0.8414");

    const silent = computeNormalizationPlan({
      integratedLufs: -72,
      truePeakDb: -65,
      lra: 0,
    });
    expect(silent.shouldNormalize).toBe(false);
    expect(silent.reason).toBe("silent");
    expect(silent.filter).toBeNull();
  });

  it("parses volumedetect stderr lines", () => {
    const sample = `
[Parsed_volumedetect_0 @ 0x55] n_samples: 480000
[Parsed_volumedetect_0 @ 0x55] mean_volume: -21.4 dB
[Parsed_volumedetect_0 @ 0x55] max_volume: -1.8 dB
`;
    expect(parseVolumeDetectStderr(sample)).toEqual({
      meanVolumeDb: -21.4,
      maxVolumeDb: -1.8,
    });
  });
});
