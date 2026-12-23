import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CLIP_RENDER_PRESET_CFG } from "@warfork-ranked/shared";
import {
  buildSafePresetCfgContent,
  buildSoftwareGlEnv,
  computeIntegerDemoJumpWindow,
  ConsoleLogTailer,
  detectAudioCaptureStrategy,
  discoverDemoAviOutput,
  formatDemoJumpTime,
  HIGH_PLUS_GRAPHICS_PROFILE_LINES,
  preparePatchedClientDir,
  resolveEffectiveCaptureFps,
} from "../src/warforkHeadless.js";
import { buildSanitizedChildEnv } from "../src/encoder.js";

describe("formatDemoJumpTime", () => {
  it("formats seconds into MM:SS", () => {
    expect(formatDemoJumpTime(0)).toBe("00:00");
    expect(formatDemoJumpTime(65.9)).toBe("01:05");
    expect(formatDemoJumpTime(612)).toBe("10:12");
  });
});

describe("resolveEffectiveCaptureFps", () => {
  it("prefers Warfork's adjusted cl_demoavi_fps when positive and finite", () => {
    expect(resolveEffectiveCaptureFps(62.5, 60)).toBe(62.5);
    expect(resolveEffectiveCaptureFps(null, 60)).toBe(60);
    expect(resolveEffectiveCaptureFps(undefined, 60)).toBe(60);
    expect(resolveEffectiveCaptureFps(0, 60)).toBe(60);
    expect(resolveEffectiveCaptureFps(Number.NaN, 60)).toBe(60);
  });
});

describe("detectAudioCaptureStrategy", () => {
  it("selects native_demoavi_wav when native AVI audio is enabled and WAV is non-silent", () => {
    expect(
      detectAudioCaptureStrategy({
        hasNativeAviAudio: true,
        nativeWavPath: "/tmp/avi/avi.wav",
        nativeWavSizeBytes: 500_000,
        nativeWavMeanDb: -22.5,
      }),
    ).toBe("native_demoavi_wav");
  });

  it("falls back to pulseaudio_null_sink when native AVI audio is disabled or WAV is silent/missing", () => {
    expect(
      detectAudioCaptureStrategy({
        hasNativeAviAudio: false,
        nativeWavPath: "/tmp/avi/avi.wav",
        nativeWavSizeBytes: 500_000,
        nativeWavMeanDb: -20,
      }),
    ).toBe("pulseaudio_null_sink");

    expect(
      detectAudioCaptureStrategy({
        hasNativeAviAudio: true,
        nativeWavPath: "/tmp/avi/avi.wav",
        nativeWavSizeBytes: 500_000,
        nativeWavMeanDb: -75,
      }),
    ).toBe("pulseaudio_null_sink");

    expect(
      detectAudioCaptureStrategy({
        hasNativeAviAudio: true,
        nativeWavPath: null,
        nativeWavSizeBytes: 0,
        nativeWavMeanDb: null,
      }),
    ).toBe("pulseaudio_null_sink");
  });
});

describe("preparePatchedClientDir", () => {
  it("returns original clientDir when patched OpenAL library does not exist", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-client-nopatch-"));
    try {
      const clientDir = join(tmp, "client");
      const scratchDir = join(tmp, "scratch");
      mkdirSync(join(clientDir, "libs"), { recursive: true });
      mkdirSync(scratchDir, { recursive: true });

      const result = await preparePatchedClientDir(
        clientDir,
        scratchDir,
        join(tmp, "missing_libsnd_openal_x86_64.so"),
      );
      expect(result).toEqual({
        clientDir,
        hasOpenAlLoopback: false,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("builds a symlink overlay replacing only libs/libsnd_openal_x86_64.so", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-client-overlay-"));
    try {
      const clientDir = join(tmp, "client");
      const scratchDir = join(tmp, "scratch");
      const patchedSo = join(tmp, "patched_libsnd_openal_x86_64.so");
      mkdirSync(join(clientDir, "libs"), { recursive: true });
      mkdirSync(join(clientDir, "basewf"), { recursive: true });
      mkdirSync(scratchDir, { recursive: true });
      writeFileSync(join(clientDir, "warfork.x86_64"), "bin");
      writeFileSync(join(clientDir, "libs", "libsnd_openal_x86_64.so"), "stock");
      writeFileSync(join(clientDir, "libs", "libref_gl_x86_64.so"), "refgl");
      writeFileSync(patchedSo, "patched");

      const result = await preparePatchedClientDir(
        clientDir,
        scratchDir,
        patchedSo,
      );
      expect(result.hasOpenAlLoopback).toBe(true);
      expect(result.clientDir).toBe(join(scratchDir, "wf-client"));

      const overlaidOpenAl = join(
        result.clientDir,
        "libs",
        "libsnd_openal_x86_64.so",
      );
      const overlaidRefGl = join(
        result.clientDir,
        "libs",
        "libref_gl_x86_64.so",
      );
      expect(readFileSync(overlaidOpenAl, "utf8")).toBe("patched");
      expect(readFileSync(overlaidRefGl, "utf8")).toBe("refgl");
      expect(
        readFileSync(join(clientDir, "libs", "libsnd_openal_x86_64.so"), "utf8"),
      ).toBe("stock");
      if (process.platform !== "win32") {
        expect(lstatSync(overlaidOpenAl).isSymbolicLink()).toBe(true);
        expect(readlinkSync(overlaidOpenAl)).toBe(patchedSo);
        expect(lstatSync(overlaidRefGl).isSymbolicLink()).toBe(true);
        expect(readlinkSync(overlaidRefGl)).toBe(
          join(clientDir, "libs", "libref_gl_x86_64.so"),
        );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("HIGH_PLUS_GRAPHICS_PROFILE_LINES", () => {
  it("includes Warfork high+ graphics profile defaults and stock lighting cvars", () => {
    expect(HIGH_PLUS_GRAPHICS_PROFILE_LINES).toEqual(
      expect.arrayContaining([
        'set r_offsetmapping "3"',
        'set r_offsetmapping_reliefmapping "1"',
        'set r_shadows_pcf "1"',
        'set r_shadows_maxtexsize "256"',
        'set r_fxaa "1"',
        'set r_soft_particles "1"',
        'set cg_shadows "2"',
        'set r_lighting_specular "1"',
        'set r_lighting_maxglsldlights "16"',
      ]),
    );
  });
});

describe("buildSafePresetCfgContent", () => {
  it("accepts default preset and rejects command injection", () => {
    const safe = buildSafePresetCfgContent(DEFAULT_CLIP_RENDER_PRESET_CFG);
    expect(safe).toContain('set fov "105"');
    expect(() =>
      buildSafePresetCfgContent('set fov "105"; quit'),
    ).toThrow(/Rejected unsafe clip render preset/i);
    expect(() =>
      buildSafePresetCfgContent("exec evil.cfg"),
    ).toThrow(/Rejected unsafe clip render preset/i);
  });
});

describe("discoverDemoAviOutput & ConsoleLogTailer", () => {
  it("discovers sequential frames and optional WAV inside nested avi/ dirs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-avi-test-"));
    try {
      const sub = join(tmp, "clip_job");
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, "000001.jpg"), "a");
      writeFileSync(join(sub, "000002.jpg"), "b");
      writeFileSync(join(sub, "000003.jpg"), "c");
      writeFileSync(join(sub, "audio.wav"), "RIFF");

      const found = discoverDemoAviOutput(tmp);
      expect(found.frameDir).toBe(sub);
      expect(found.frameExt).toBe(".jpg");
      expect(found.framePattern).toBe(join(sub, "%06d.jpg"));
      expect(found.frameCount).toBe(3);
      expect(found.firstFrameNumber).toBe(1);
      expect(found.wavPath).toBe(join(sub, "audio.wav"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("tails newly appended console.log lines and strips Warfork color codes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-tail-test-"));
    const logPath = join(tmp, "console.log");
    writeFileSync(logPath, "old line\n", "utf8");
    const tailer = new ConsoleLogTailer(logPath, { pollIntervalMs: 25 });
    try {
      tailer.start();
      const cursor = tailer.getCursor();
      const promise = tailer.waitForLine(
        (clean) => clean.includes("__WF_CLIP_BOOT_READY__"),
        2000,
        { fromCursor: cursor },
      );
      writeFileSync(
        logPath,
        "old line\n^2__WF_CLIP_BOOT_READY__^7\n",
        "utf8",
      );
      const entry = await promise;
      expect(entry.cleanLine).toBe("__WF_CLIP_BOOT_READY__");
    } finally {
      tailer.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("computes integer demojump window preserving fractional lead-in seconds", () => {
    expect(computeIntegerDemoJumpWindow(45.8)).toEqual({
      jumpSec: 43,
      actualLeadInSec: 2.8,
    });
    expect(computeIntegerDemoJumpWindow(1.2)).toEqual({
      jumpSec: 0,
      actualLeadInSec: 1.2,
    });
  });

  it("strips DATABASE_URL and R2 secrets from sanitized child process env", () => {
    const prevDb = process.env.DATABASE_URL;
    const prevR2 = process.env.R2_SECRET_ACCESS_KEY;
    process.env.DATABASE_URL = "postgres://secret";
    process.env.R2_SECRET_ACCESS_KEY = "super-secret";
    try {
      const clean = buildSanitizedChildEnv({ DISPLAY: ":99" });
      expect(clean.DATABASE_URL).toBeUndefined();
      expect(clean.R2_SECRET_ACCESS_KEY).toBeUndefined();
      expect(clean.DISPLAY).toBe(":99");
    } finally {
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
      if (prevR2 === undefined) delete process.env.R2_SECRET_ACCESS_KEY;
      else process.env.R2_SECRET_ACCESS_KEY = prevR2;
    }
  });

  it("restricts grave console toggle strictly to initial boot ping, never inside runCommands()", () => {
    const srcPath = join(
      import.meta.dirname,
      "..",
      "src",
      "warforkHeadless.ts",
    );
    const src = readFileSync(srcPath, "utf8");
    const graveMatches = src.match(/sendXdotoolKey\([^)]*"grave"\)/g) ?? [];
    expect(graveMatches).toHaveLength(1);
    expect(src).not.toContain("allowConsoleToggle");
  });
});

describe("buildSoftwareGlEnv", () => {
  it("routes OpenGL through Mesa Zink + Lavapipe when Lavapipe ICD exists", () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-lvp-icd-"));
    try {
      const icdPath = join(tmp, "lvp_icd.json");
      writeFileSync(icdPath, "{}", "utf8");
      expect(buildSoftwareGlEnv(icdPath)).toEqual({
        LIBGL_ALWAYS_SOFTWARE: "1",
        MESA_LOADER_DRIVER_OVERRIDE: "zink",
        GALLIUM_DRIVER: "zink",
        VK_ICD_FILENAMES: icdPath,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to LIBGL_ALWAYS_SOFTWARE=1 when Lavapipe ICD is absent", () => {
    const missingIcd = join(tmpdir(), `wf-missing-lvp-${Date.now()}.json`);
    expect(buildSoftwareGlEnv(missingIcd)).toEqual({
      LIBGL_ALWAYS_SOFTWARE: "1",
    });
  });
});
