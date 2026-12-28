import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { copyFile, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import {
  LEAD_IN_SEC,
  stripWarforkColors,
  validateClipRenderPresetCfg,
  type ClipRenderTier,
} from "@warfork-ranked/shared";
import { prepareJobHomeBasewf } from "./assets.js";
import {
  buildSanitizedChildEnv,
  measureAudioMeanVolumeDb,
  RENDER_TIER_SPECS,
} from "./encoder.js";
import { defaultLogger, type Logger } from "./logger.js";

const DEMO_LOAD_ERROR_MATCHERS: ReadonlyArray<{
  pattern: RegExp;
  message: string;
}> = [
  { pattern: /No valid demo file found/i, message: "No valid demo file found" },
  { pattern: /Can't find demo/i, message: "Can't find demo" },
  { pattern: /Unable to open demo/i, message: "Unable to open demo" },
  { pattern: /Couldn't open file/i, message: "Couldn't open file" },
  { pattern: /^ERROR:/i, message: "Warfork ERROR while loading demo" },
  {
    pattern: /Failed to load client game/i,
    message: "Failed to load client game module",
  },
];

const DEMO_LOADED_RE =
  /^(?:cam:\s*demos\/|CL_GameModule_Init:|Playing demo)/i;

export const PATCHED_SND_OPENAL_PATH =
  "/usr/local/lib/warfork-clip/libsnd_openal_x86_64.so";

export const LAVAPIPE_ICD_PATH = "/usr/share/vulkan/icd.d/lvp_icd.json";

/**
 * Builds the Mesa software OpenGL environment for headless Warfork rendering.
 * Routes OpenGL through Mesa Zink + Vulkan Lavapipe when the Lavapipe ICD is
 * present to avoid the direct-llvmpipe black-triangle rendering artifact, and
 * falls back cleanly to plain `LIBGL_ALWAYS_SOFTWARE=1` otherwise.
 */
export function buildSoftwareGlEnv(
  lavapipeIcdPath: string = LAVAPIPE_ICD_PATH,
): Record<string, string> {
  if (existsSync(lavapipeIcdPath)) {
    return {
      LIBGL_ALWAYS_SOFTWARE: "1",
      MESA_LOADER_DRIVER_OVERRIDE: "zink",
      GALLIUM_DRIVER: "zink",
      VK_ICD_FILENAMES: lavapipeIcdPath,
    };
  }
  return {
    LIBGL_ALWAYS_SOFTWARE: "1",
  };
}

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".tga"]);

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeNonce(): string {
  return randomBytes(6).toString("hex");
}

/**
 * Formats seconds into `MM:SS` for Warfork `demojump`.
 */
export function formatDemoJumpTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Computes integer-second `demojump MM:SS` target and exact lead-in seconds to
 * trim in FFmpeg so sub-second fractional parts of `startSec` are never lost.
 */
export function computeIntegerDemoJumpWindow(
  startSec: number,
  leadInSec: number = LEAD_IN_SEC,
): { jumpSec: number; actualLeadInSec: number } {
  const safeStart = Math.max(0, Number(startSec) || 0);
  const safeLead = Math.max(0, Number(leadInSec) || 0);
  const jumpSec = Math.floor(Math.max(0, safeStart - safeLead));
  const actualLeadInSec = Math.round((safeStart - jumpSec) * 1000) / 1000;
  return { jumpSec, actualLeadInSec };
}

async function linkOrCopyDemo(srcPath: string, destPath: string): Promise<void> {
  try {
    await symlink(srcPath, destPath);
  } catch {
    await copyFile(srcPath, destPath);
  }
}

async function countAviFramesAsync(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir);
    let count = 0;
    for (const name of entries) {
      if (IMAGE_EXTENSIONS.has(extname(name).toLowerCase())) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

export interface ConsoleLogEntry {
  line: string;
  cleanLine: string;
  cursor: number;
}

interface LogWaiter {
  matcher: RegExp | ((cleanLine: string, rawLine: string) => boolean);
  fromCursor: number;
  abortMatchers: ReadonlyArray<{ pattern: RegExp; message: string }> | null;
  signal: AbortSignal | null;
  onAbort: (() => void) | null;
  resolve: (entry: ConsoleLogEntry) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Polls Warfork's `console.log` from its initial byte offset with cursor-based
 * matching to avoid race conditions during echo-nonce handshakes.
 */
export class ConsoleLogTailer {
  private readonly logPath: string;
  private readonly pollIntervalMs: number;
  private readonly maxBufferedLines: number;
  private readonly onLine: ((entry: ConsoleLogEntry) => void) | null;
  private offset = 0;
  private remainder = "";
  private lines: ConsoleLogEntry[] = [];
  private baseCursor = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private waiters = new Set<LogWaiter>();

  constructor(
    logPath: string,
    options: {
      pollIntervalMs?: number;
      maxBufferedLines?: number;
      onLine?: (entry: ConsoleLogEntry) => void;
    } = {},
  ) {
    this.logPath = logPath;
    this.pollIntervalMs = options.pollIntervalMs ?? 100;
    this.maxBufferedLines = options.maxBufferedLines ?? 2000;
    this.onLine = options.onLine ?? null;
  }

  getCursor(): number {
    return this.baseCursor + this.lines.length;
  }

  start(fromStart = false): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.remainder = "";
    this.lines = [];
    this.baseCursor = 0;
    this.offset =
      !fromStart && existsSync(this.logPath) ? statSync(this.logPath).size : 0;

    this.timer = setInterval(() => {
      this.poll();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  poll(): void {
    if (!this.running || !existsSync(this.logPath)) {
      return;
    }

    let fd: number | undefined;
    try {
      fd = openSync(this.logPath, "r");
      const st = fstatSync(fd);
      if (st.size < this.offset) {
        this.offset = 0;
        this.remainder = "";
      }
      if (st.size === this.offset) {
        return;
      }

      const bytesToRead = st.size - this.offset;
      const buf = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = readSync(fd, buf, 0, bytesToRead, this.offset);
      this.offset += bytesRead;
      if (bytesRead <= 0) {
        return;
      }

      const chunk = this.remainder + buf.subarray(0, bytesRead).toString("utf8");
      const parts = chunk.split(/\r?\n/);
      this.remainder = parts.pop() ?? "";

      for (const rawLine of parts) {
        this.pushLine(rawLine);
      }
    } catch {
      // File may be momentarily rotated/locked; retry on next poll
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  private pushLine(rawLine: string): void {
    const cleanLine = stripWarforkColors(rawLine);
    const entry: ConsoleLogEntry = {
      line: rawLine,
      cleanLine,
      cursor: this.getCursor(),
    };
    this.lines.push(entry);

    if (this.lines.length > this.maxBufferedLines) {
      const overflow = this.lines.length - this.maxBufferedLines;
      this.lines.splice(0, overflow);
      this.baseCursor += overflow;
    }

    if (this.onLine) {
      try {
        this.onLine(entry);
      } catch {
        // ignore listener errors
      }
    }

    for (const waiter of [...this.waiters]) {
      this.checkWaiter(waiter, entry);
    }
  }

  private checkWaiter(waiter: LogWaiter, entry: ConsoleLogEntry): void {
    if (entry.cursor < waiter.fromCursor) {
      return;
    }
    if (waiter.abortMatchers) {
      for (const abort of waiter.abortMatchers) {
        if (abort.pattern.test(entry.cleanLine)) {
          this.settleWaiter(
            waiter,
            null,
            new Error(`${abort.message}: ${entry.cleanLine.trim()}`),
          );
          return;
        }
      }
    }

    const matched =
      typeof waiter.matcher === "function"
        ? waiter.matcher(entry.cleanLine, entry.line)
        : waiter.matcher.test(entry.cleanLine);
    if (matched) {
      this.settleWaiter(waiter, entry, null);
    }
  }

  private settleWaiter(
    waiter: LogWaiter,
    entry: ConsoleLogEntry | null,
    err: Error | null,
  ): void {
    if (!this.waiters.has(waiter)) {
      return;
    }
    this.waiters.delete(waiter);
    if (waiter.timer) {
      clearTimeout(waiter.timer);
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    if (err) {
      waiter.reject(err);
    } else if (entry) {
      waiter.resolve(entry);
    }
  }

  waitForLine(
    matcher: RegExp | ((cleanLine: string, rawLine: string) => boolean),
    timeoutMs: number,
    options: {
      fromCursor?: number;
      abortMatchers?: ReadonlyArray<{ pattern: RegExp; message: string }>;
      signal?: AbortSignal;
      label?: string;
    } = {},
  ): Promise<ConsoleLogEntry> {
    const fromCursor = options.fromCursor ?? this.getCursor();
    const label = options.label ?? "expected console line";
    this.poll();

    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        const reason = options.signal.reason;
        reject(reason instanceof Error ? reason : new Error(String(reason || "Aborted")));
        return;
      }

      const waiter: LogWaiter = {
        matcher,
        fromCursor,
        abortMatchers: options.abortMatchers ?? null,
        signal: options.signal ?? null,
        onAbort: null,
        resolve,
        reject,
        timer: null,
      };
      this.waiters.add(waiter);

      const startIdx = Math.max(0, fromCursor - this.baseCursor);
      for (let i = startIdx; i < this.lines.length; i++) {
        this.checkWaiter(waiter, this.lines[i]!);
        if (!this.waiters.has(waiter)) {
          return;
        }
      }

      waiter.timer = setTimeout(() => {
        this.settleWaiter(
          waiter,
          null,
          new Error(`Timed out waiting for ${label} after ${timeoutMs}ms.`),
        );
      }, timeoutMs);

      if (options.signal) {
        waiter.onAbort = () => {
          const reason = options.signal?.reason;
          this.settleWaiter(
            waiter,
            null,
            reason instanceof Error ? reason : new Error(String(reason || "Aborted")),
          );
        };
        options.signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
    });
  }

  getRecentLines(count = 15): string[] {
    return this.lines.slice(-count).map((l) => l.cleanLine);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const err = new Error("ConsoleLogTailer stopped.");
    for (const waiter of [...this.waiters]) {
      this.settleWaiter(waiter, null, err);
    }
  }
}

export type AudioCaptureStrategy = "native_demoavi_wav" | "pulseaudio_null_sink";

export interface AudioStrategyInput {
  hasNativeAviAudio: boolean;
  nativeWavPath: string | null;
  nativeWavSizeBytes: number;
  nativeWavMeanDb: number | null;
}

/**
 * Decides whether the native `demoavi` `.wav` output is valid & non-silent
 * (via OpenAL Soft `ALC_SOFT_loopback` or `libsnd_qf_x86_64.so`) or whether
 * to fall back to the `320×240` PulseAudio null-sink OpenAL audio pass.
 */
export function detectAudioCaptureStrategy(
  input: AudioStrategyInput,
): AudioCaptureStrategy {
  if (
    input.hasNativeAviAudio &&
    input.nativeWavPath !== null &&
    input.nativeWavSizeBytes > 44 &&
    input.nativeWavMeanDb !== null &&
    input.nativeWavMeanDb > -60
  ) {
    return "native_demoavi_wav";
  }
  return "pulseaudio_null_sink";
}

/**
 * Creates a lightweight per-job symlink overlay of `warforkClientDir` inside
 * `scratchDir` replacing only `libs/libsnd_openal_x86_64.so` with the
 * loopback-patched `.so`, leaving read-only `/opt/warfork-client` untouched.
 */
export async function preparePatchedClientDir(
  warforkClientDir: string,
  scratchDir: string,
  patchedSndOpenAlPath: string = PATCHED_SND_OPENAL_PATH,
): Promise<{ clientDir: string; hasOpenAlLoopback: boolean }> {
  if (!existsSync(patchedSndOpenAlPath)) {
    return { clientDir: warforkClientDir, hasOpenAlLoopback: false };
  }

  const overlayDir = join(scratchDir, "wf-client");
  const overlayLibsDir = join(overlayDir, "libs");
  await rm(overlayDir, { recursive: true, force: true });
  await mkdir(overlayLibsDir, { recursive: true });

  const makeLink = async (src: string, dest: string): Promise<void> => {
    if (process.platform === "win32") {
      const isDir = statSync(src).isDirectory();
      try {
        await symlink(src, dest, isDir ? "junction" : "file");
      } catch {
        if (!isDir) {
          await copyFile(src, dest);
        } else {
          throw new Error(`Failed to link directory "${src}" -> "${dest}"`);
        }
      }
    } else {
      await symlink(src, dest);
    }
  };

  const rootEntries = await readdir(warforkClientDir);
  for (const name of rootEntries) {
    if (name === "libs") {
      continue;
    }
    await makeLink(join(warforkClientDir, name), join(overlayDir, name));
  }

  const srcLibsDir = join(warforkClientDir, "libs");
  if (existsSync(srcLibsDir)) {
    const libEntries = await readdir(srcLibsDir);
    for (const name of libEntries) {
      if (name === "libsnd_openal_x86_64.so") {
        continue;
      }
      await makeLink(join(srcLibsDir, name), join(overlayLibsDir, name));
    }
  }

  await makeLink(
    patchedSndOpenAlPath,
    join(overlayLibsDir, "libsnd_openal_x86_64.so"),
  );

  return { clientDir: overlayDir, hasOpenAlLoopback: true };
}

/**
 * Resolves the effective capture framerate for FFmpeg/frame-counting,
 * preferring Warfork's runtime-adjusted `cl_demoavi_fps` (e.g. `62.5`) when
 * observed, otherwise falling back to the tier's target FPS.
 */
export function resolveEffectiveCaptureFps(
  adjustedDemoAviFps: number | null | undefined,
  fallbackFps: number,
): number {
  if (
    typeof adjustedDemoAviFps === "number" &&
    Number.isFinite(adjustedDemoAviFps) &&
    adjustedDemoAviFps > 0
  ) {
    return adjustedDemoAviFps;
  }
  return fallbackFps;
}

export interface DemoAviOutputSummary {
  frameDir: string | null;
  frameExt: string | null;
  framePattern: string | null;
  frameCount: number;
  firstFrameNumber: number;
  wavPath: string | null;
}

/**
 * Recursively scans `<homeBasewf>/avi/` to discover Warfork's `demoavi` frame
 * output directory, sequential image extension (`.jpg` / `.png` / `.tga`),
 * frame count, first frame number (e.g. `1` for `000001.jpg`), and optional
 * native `.wav` file.
 */
export function discoverDemoAviOutput(aviRootDir: string): DemoAviOutputSummary {
  if (!existsSync(aviRootDir)) {
    return {
      frameDir: null,
      frameExt: null,
      framePattern: null,
      frameCount: 0,
      firstFrameNumber: 0,
      wavPath: null,
    };
  }

  let bestDir: string | null = null;
  let bestExt: string | null = null;
  let bestCount = 0;
  let bestFirstNum = 0;
  let wavPath: string | null = null;

  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    const countByExt = new Map<string, number>();
    const minNumByExt = new Map<string, number>();

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const lowerExt = extname(entry.name).toLowerCase();
      if (lowerExt === ".wav" && wavPath === null) {
        wavPath = fullPath;
      } else if (IMAGE_EXTENSIONS.has(lowerExt)) {
        const m = /^(\d+)\./.exec(entry.name);
        if (m?.[1]) {
          countByExt.set(lowerExt, (countByExt.get(lowerExt) ?? 0) + 1);
          const num = Number.parseInt(m[1], 10);
          const prevMin = minNumByExt.get(lowerExt);
          if (prevMin === undefined || num < prevMin) {
            minNumByExt.set(lowerExt, num);
          }
        }
      }
    }

    for (const [ext, count] of countByExt.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestDir = dir;
        bestExt = ext;
        bestFirstNum = minNumByExt.get(ext) ?? 0;
      }
    }
  };

  walk(aviRootDir);

  return {
    frameDir: bestDir,
    frameExt: bestExt,
    framePattern: bestDir && bestExt ? join(bestDir, `%06d${bestExt}`) : null,
    frameCount: bestCount,
    firstFrameNumber: bestFirstNum,
    wavPath,
  };
}

/**
 * Validates preset `.cfg` strictly against the Phase 5 cvar allowlist before
 * writing it to disk for `warfork.x86_64`.
 */
export function buildSafePresetCfgContent(rawPresetCfg: string): string {
  const validated = validateClipRenderPresetCfg(rawPresetCfg);
  if (!validated.ok) {
    const summary = validated.errors
      .slice(0, 5)
      .map((e) => `line ${e.line}: ${e.message}`)
      .join("; ");
    throw new Error(`Rejected unsafe clip render preset .cfg: ${summary}`);
  }
  return `${validated.normalizedCfg}\n`;
}

export async function killChildProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([
    new Promise<void>((resolve) => proc.once("exit", () => resolve())),
    delay(3000),
  ]);
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill("SIGKILL");
      await Promise.race([
        new Promise<void>((resolve) => proc.once("exit", () => resolve())),
        delay(2_000),
      ]);
    } catch {
      // ignore
    }
  }
}

function pickFreeXvfbDisplay(preferredDisplay: string): {
  display: string;
  displayNum: number;
} {
  const parsed = Number.parseInt(
    preferredDisplay.replace(/^:/, "").split(".")[0] ?? "99",
    10,
  );
  const startNum = Number.isInteger(parsed) && parsed > 0 ? parsed : 99;
  for (let n = startNum; n <= startNum + 50; n++) {
    if (
      !existsSync(`/tmp/.X${n}-lock`) &&
      !existsSync(`/tmp/.X11-unix/X${n}`)
    ) {
      return { display: `:${n}`, displayNum: n };
    }
  }
  return { display: `:${startNum}`, displayNum: startNum };
}

async function startXvfb(
  preferredDisplay: string,
  width: number,
  height: number,
): Promise<{ proc: ChildProcess; display: string }> {
  const { display, displayNum } = pickFreeXvfbDisplay(preferredDisplay);
  const proc = spawn(
    "Xvfb",
    [
      display,
      "-screen",
      "0",
      `${width}x${height}x24`,
      "-nolisten",
      "tcp",
      "-ac",
      "+extension",
      "GLX",
      "+render",
      "-noreset",
    ],
    { env: buildSanitizedChildEnv(), stdio: "ignore" },
  );
  let spawnErr: Error | null = null;
  proc.once("error", (err) => {
    spawnErr = err;
  });

  // Wait deterministically for the X11 Unix socket to appear (up to 5s)
  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw new Error(
        `Xvfb (${display}) failed to spawn: ${(spawnErr as Error).message}`,
      );
    }
    if (proc.exitCode !== null) {
      throw new Error(
        `Xvfb (${display}) exited immediately with code ${proc.exitCode}.`,
      );
    }
    if (existsSync(socketPath)) {
      await delay(150);
      if (proc.exitCode !== null) {
        throw new Error(
          `Xvfb (${display}) exited during settle with code ${proc.exitCode}.`,
        );
      }
      return { proc, display };
    }
    await delay(100);
  }

  await killChildProcess(proc);
  throw new Error(
    `Timed out waiting for Xvfb (${display}) socket at ${socketPath}.`,
  );
}

async function startIsolatedPulseAudio(
  scratchDir: string,
): Promise<{ proc: ChildProcess; env: Record<string, string> }> {
  const xdgRuntimeDir = join(scratchDir, "pulse-run");
  const pulseHomeDir = join(scratchDir, "pulse-home");
  await mkdir(xdgRuntimeDir, { recursive: true, mode: 0o700 });
  await mkdir(pulseHomeDir, { recursive: true });

  const env: Record<string, string> = {
    XDG_RUNTIME_DIR: xdgRuntimeDir,
    HOME: pulseHomeDir,
    PULSE_SERVER: `unix:${join(xdgRuntimeDir, "pulse", "native")}`,
    PULSE_SINK: "wf_clip_sink",
  };

  const proc = spawn(
    "pulseaudio",
    [
      "--daemonize=no",
      "--exit-idle-time=-1",
      "--disallow-exit",
      "--load=module-native-protocol-unix",
      "--load=module-null-sink sink_name=wf_clip_sink sink_properties=device.description=wf_clip_sink",
    ],
    {
      env: buildSanitizedChildEnv(env),
      stdio: "ignore",
    },
  );
  let spawnErr: Error | null = null;
  proc.once("error", (err) => {
    spawnErr = err;
  });

  // Wait until pactl can talk to our isolated PulseAudio server
  const deadline = Date.now() + 8000;
  let ready = false;
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw new Error(
        `pulseaudio failed to spawn: ${(spawnErr as Error).message}`,
      );
    }
    if (proc.exitCode !== null) {
      throw new Error(`pulseaudio exited early with code ${proc.exitCode}.`);
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const check = spawn("pactl", ["info"], {
          env: buildSanitizedChildEnv(env),
          stdio: "ignore",
        });
        const killTimer = setTimeout(() => {
          try {
            check.kill("SIGKILL");
          } catch {
            // ignore
          }
          reject(new Error("pactl info timed out"));
        }, 2000);
        check.once("exit", (code) => {
          clearTimeout(killTimer);
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`pactl exit ${code}`));
          }
        });
        check.once("error", (err) => {
          clearTimeout(killTimer);
          reject(err);
        });
      });
      ready = true;
      break;
    } catch {
      await delay(200);
    }
  }

  if (!ready) {
    await killChildProcess(proc);
    throw new Error("Timed out waiting for isolated PulseAudio server.");
  }

  return { proc, env };
}

async function sendXdotoolKey(display: string, key: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("xdotool", ["key", "--clearmodifiers", key], {
      env: buildSanitizedChildEnv({ DISPLAY: display }),
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`xdotool key "${key}" timed out after 10s`));
    }, 10_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`xdotool exited with ${code}`));
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export const HIGH_PLUS_GRAPHICS_PROFILE_LINES: readonly string[] = [
  'set r_picmip "0"',
  'set r_skymip "0"',
  'set r_fastsky "0"',
  'set r_texturemode "GL_LINEAR_MIPMAP_LINEAR"',
  'set r_texturefilter "16"',
  'set r_texturecompression "0"',
  'set r_detailtextures "1"',
  'set r_portalmaps "1"',
  'set r_portalmaps_maxtexsize "2048"',
  'set r_lodbias "0"',
  'set r_subdivisions "4"',
  'set r_texturebits "0"',
  'set r_colorbits "0"',
  'set r_dynamiclight "1"',
  'set r_lighting_vertexlight "0"',
  'set r_lighting_deluxemapping "1"',
  'set r_lighting_specular "1"',
  'set r_lighting_maxglsldlights "16"',
  'set r_offsetmapping "3"',
  'set r_offsetmapping_reliefmapping "1"',
  'set r_shadows_pcf "1"',
  'set r_shadows_maxtexsize "256"',
  'set r_fxaa "1"',
  'set r_soft_particles "1"',
  'set cg_colorCorrection "1"',
  'set cg_shadows "2"',
  'set cg_outlineModels "1"',
  'set cg_outlineWorld "0"',
  'set cg_outlinePlayers "1"',
  'set cg_simpleItems "0"',
  'set cg_weaponflashes "2"',
];

interface WarforkSessionOptions {
  clientDir: string;
  homeDir: string;
  homeBasewfDir: string;
  display: string;
  width: number;
  height: number;
  presetCfgContent: string;
  extraCvars: Record<string, string>;
  extraCliArgs?: string[];
  extraEnv?: Record<string, string>;
  timeoutMs: number;
}

class HeadlessWarforkSession {
  private readonly opts: WarforkSessionOptions;
  private readonly cmdCfgPath: string;
  private readonly consoleLogPath: string;
  private readonly tailer: ConsoleLogTailer;
  private proc: ChildProcess | null = null;
  private exitAbort = new AbortController();
  public demoCompleted = false;
  public adjustedDemoAviFps: number | null = null;

  constructor(opts: WarforkSessionOptions) {
    this.opts = opts;
    this.cmdCfgPath = join(opts.homeBasewfDir, "wf_clip_cmd.cfg");
    this.consoleLogPath = join(opts.homeBasewfDir, "console.log");
    this.tailer = new ConsoleLogTailer(this.consoleLogPath, {
      pollIntervalMs: 100,
      onLine: (entry) => {
        const trimmed = entry.cleanLine.trim();
        if (/^Demo completed\.?$/i.test(trimmed)) {
          this.demoCompleted = true;
        }
        const fpsMatch = trimmed.match(
          /^cl_demoavi_fps value has been adjusted to (\d+(?:\.\d+)?)$/i,
        );
        if (fpsMatch?.[1] && this.adjustedDemoAviFps === null) {
          const parsed = Number.parseFloat(fpsMatch[1]);
          if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 240) {
            this.adjustedDemoAviFps = parsed;
          }
        }
      },
    });
  }

  async launch(): Promise<void> {
    const presetPath = join(this.opts.homeBasewfDir, "wf_clip_preset.cfg");
    await writeFile(presetPath, this.opts.presetCfgContent, "utf8");

    // Warfork's stock default.cfg resets logconsole to "", and warfork.x86_64
    // enforces a strict MAX_NUM_ARGVS (~50) CLI argument limit. Place visual,
    // preset, and demoavi cvars in autoexec.cfg so argv stays tiny (~10 args).
    const extraCvarLines = Object.entries(this.opts.extraCvars).map(
      ([k, v]) => `set ${k} "${v}"`,
    );
    const autoexecPath = join(this.opts.homeBasewfDir, "autoexec.cfg");
    await writeFile(
      autoexecPath,
      [
        // In-game high+ graphics profile defaults before preset so admin
        // presets retain authority over cosmetic visual settings.
        ...HIGH_PLUS_GRAPHICS_PROFILE_LINES,
        "exec wf_clip_preset.cfg",
        // Safety-critical engine & logging cvars enforced AFTER preset
        'seta logconsole "console.log"',
        'seta logconsole_flush "1"',
        'set cg_autoaction_screenshot "0"',
        'set cg_autoaction_demo "0"',
        'set cg_autoaction_stats "0"',
        'set r_multithreading "0"',
        ...extraCvarLines,
        'bind F8 "exec wf_clip_cmd.cfg"',
        "",
      ].join("\n"),
      "utf8",
    );

    const xdgDataHome = join(this.opts.homeDir, ".local", "share");
    const xdgCacheHome = join(this.opts.homeDir, ".cache");
    await mkdir(xdgCacheHome, { recursive: true });

    this.tailer.start(true);
    const bootCursor = this.tailer.getCursor();

    const binaryPath = join(this.opts.clientDir, "warfork.x86_64");
    const args = [
      "+set",
      "fs_basepath",
      this.opts.clientDir,
      "+set",
      "fs_usehomedir",
      "1",
      "+set",
      "vid_fullscreen",
      "0",
      "+set",
      "vid_width",
      String(this.opts.width),
      "+set",
      "vid_height",
      String(this.opts.height),
      "+set",
      "r_multithreading",
      "0",
      ...(this.opts.extraCliArgs ?? []),
      "+toggleconsole",
      "+wait",
      "+echo",
      "__WF_CLIP_BOOT_READY__",
    ];

    let stderrTail = "";
    this.proc = spawn(binaryPath, args, {
      cwd: this.opts.clientDir,
      env: buildSanitizedChildEnv({
        HOME: this.opts.homeDir,
        XDG_DATA_HOME: xdgDataHome,
        XDG_CACHE_HOME: xdgCacheHome,
        DISPLAY: this.opts.display,
        ...buildSoftwareGlEnv(),
        LP_NUM_THREADS: process.env.LP_NUM_THREADS ?? "2",
        SDL_VIDEODRIVER: "x11",
        ...(this.opts.extraEnv ?? {}),
      }),
      stdio: ["ignore", "ignore", "pipe"],
    });

    this.proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
    });

    this.proc.once("exit", (code, signal) => {
      const cleanedStderr = stderrTail.trim().replace(/\s+/g, " ");
      this.exitAbort.abort(
        new Error(
          `warfork.x86_64 exited (code=${code}, signal=${signal})${cleanedStderr ? `: ${cleanedStderr}` : "."}`,
        ),
      );
    });
    this.proc.once("error", (err) => {
      this.exitAbort.abort(err);
    });

    try {
      await this.tailer.waitForLine(
        (clean) => clean.includes("__WF_CLIP_BOOT_READY__"),
        Math.min(45_000, this.opts.timeoutMs),
        {
          fromCursor: bootCursor,
          signal: this.exitAbort.signal,
          label: "__WF_CLIP_BOOT_READY__",
        },
      );
    } catch (err: unknown) {
      const tail = this.tailer.getRecentLines(15).join(" | ");
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}${tail ? ` [console tail: ${tail}]` : ""}`,
        { cause: err },
      );
    }

    // Confirm F8 trigger works via xdotool (allow toggling console only on initial boot ping)
    await this.runCommands([], {
      timeoutMs: 15_000,
      label: "boot ping",
      onRetry: async (retryCount) => {
        if (retryCount % 3 === 0) {
          await sendXdotoolKey(this.opts.display, "grave").catch(() => {});
          await delay(80);
        }
      },
    });
  }

  async runCommands(
    lines: string[],
    options: {
      timeoutMs?: number;
      label?: string;
      abortMatchers?: ReadonlyArray<{ pattern: RegExp; message: string }>;
      retryable?: boolean;
      retryIntervalMs?: number;
      onRetry?: (retryCount: number) => Promise<void>;
    } = {},
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 20_000;
    const label = options.label ?? "command";
    const retryable = options.retryable ?? true;
    const retryIntervalMs = options.retryIntervalMs ?? 2500;
    const onRetry = options.onRetry;
    const token = `__WF_CLIP_ACK_${makeNonce()}__`;
    const cursor = this.tailer.getCursor();
    await writeFile(
      this.cmdCfgPath,
      `${[...lines, `echo ${token}`].join("\n")}\n`,
      "utf8",
    );

    const waitPromise = this.tailer.waitForLine(
      (clean) => clean.includes(token),
      timeoutMs,
      {
        fromCursor: cursor,
        abortMatchers: options.abortMatchers,
        signal: this.exitAbort.signal,
        label,
      },
    );

    let settled = false;
    waitPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    let retryCount = 0;
    await sendXdotoolKey(this.opts.display, "F8").catch(() => {});
    const retryTimer = retryable
      ? setInterval(() => {
          if (settled) {
            return;
          }
          retryCount += 1;
          void (async () => {
            if (onRetry) {
              await onRetry(retryCount).catch(() => {});
            }
            await sendXdotoolKey(this.opts.display, "F8").catch(() => {});
          })();
        }, retryIntervalMs)
      : null;

    try {
      await waitPromise;
    } catch (err: unknown) {
      const tail = this.tailer.getRecentLines(15).join(" | ");
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}${tail ? ` [console tail: ${tail}]` : ""}`,
        { cause: err },
      );
    } finally {
      settled = true;
      if (retryTimer) {
        clearInterval(retryTimer);
      }
    }
  }

  get hasExited(): boolean {
    return this.exitAbort.signal.aborted;
  }

  get exitReason(): string {
    const r = this.exitAbort.signal.reason;
    return r instanceof Error ? r.message : String(r ?? "warfork.x86_64 exited unexpectedly");
  }

  async loadDemo(demoRelName: string): Promise<void> {
    await this.runCommands([], {
      timeoutMs: 15_000,
      label: `pre-demo-load ping (${demoRelName})`,
      retryable: true,
      retryIntervalMs: 1000,
    });

    const cursor = this.tailer.getCursor();
    const loadedAck = this.tailer.waitForLine(
      (clean) => DEMO_LOADED_RE.test(clean.trim()),
      25_000,
      {
        fromCursor: cursor,
        abortMatchers: DEMO_LOAD_ERROR_MATCHERS,
        signal: this.exitAbort.signal,
        label: `demo load (${demoRelName})`,
      },
    );

    await Promise.all([
      this.runCommands([`demo "${demoRelName}"`], {
        timeoutMs: 25_000,
        label: `demo cmd (${demoRelName})`,
        retryable: false,
        abortMatchers: DEMO_LOAD_ERROR_MATCHERS,
      }),
      loadedAck,
    ]);
    this.demoCompleted = false;
    // Wait until Warfork finishes loading map/model textures and is actively
    // accepting F8 key triggers before issuing non-retrying toggle commands.
    await this.runCommands([], {
      timeoutMs: 30_000,
      label: `post-demo-load ping (${demoRelName})`,
      retryable: true,
      retryIntervalMs: 1000,
    });
    await delay(200);
  }

  async lockMultipov(povStepOffset: number): Promise<void> {
    const steps = Math.max(0, Math.floor(povStepOffset));
    if (steps === 0) {
      return;
    }
    await delay(500);
    await this.runCommands([], {
      timeoutMs: 30_000,
      label: "pre-pov-switch ping",
      retryable: true,
      retryIntervalMs: 1000,
    });
    for (let i = 0; i < steps; i++) {
      await this.runCommands(["weapnext"], {
        timeoutMs: 30_000,
        label: `weapnext (${i + 1}/${steps})`,
        retryable: false,
      });
      await delay(150);
    }
  }

  async jumpTo(seconds: number, settleMs = 500): Promise<void> {
    const mmss = formatDemoJumpTime(seconds);
    await this.runCommands([`demojump ${mmss}`], {
      timeoutMs: 20_000,
      label: `demojump ${mmss}`,
      retryable: false,
    });
    if (settleMs > 0) {
      await delay(settleMs);
    }
  }

  getRecentConsoleLines(count = 15): string[] {
    return this.tailer.getRecentLines(count);
  }

  async shutdown(): Promise<void> {
    try {
      if (this.proc && this.proc.exitCode === null) {
        await writeFile(this.cmdCfgPath, "quit\n", "utf8").catch(() => {});
        await sendXdotoolKey(this.opts.display, "F8").catch(() => {});
        await Promise.race([
          new Promise<void>((resolve) =>
            this.proc?.once("exit", () => resolve()),
          ),
          delay(3000),
        ]);
      }
    } finally {
      await killChildProcess(this.proc);
      this.proc = null;
      this.tailer.stop();
    }
  }
}

export interface HeadlessCaptureInput {
  demoFilePath: string;
  povCleanName: string;
  povStepOffset?: number;
  startSec: number;
  endSec: number;
  tier: ClipRenderTier;
  presetCfg: string;
  warforkClientDir: string;
  clipAssetsDir: string;
  scratchDir: string;
  xvfbDisplay: string;
  ffmpegPath?: string;
  deadlineMs?: number;
  logger?: Logger;
  onProgress?: (pct: number, stage: string) => void | Promise<void>;
}

export interface HeadlessCaptureResult {
  videoInputPattern: string;
  frameCount: number;
  firstFrameNumber: number;
  captureFps: number;
  audioPath: string;
  audioStrategy: AudioCaptureStrategy;
  jumpSec: number;
  actualLeadInSec: number;
  audioLeadInSec: number;
  clipDurationSec: number;
}

/**
 * Runs headless Linux Warfork capture inside isolated Xvfb + Mesa `llvmpipe`:
 * - Pass A: Offline `demoavi` at target resolution & 60 FPS for exact frame count.
 * - Audio auto-detect: uses native `demoavi` `.wav` if `snd_qf` wrote non-silent
 *   audio, otherwise runs Pass B (`320×240`, `r_picmip 16`, `r_drawflat 1`)
 *   routed into an isolated PulseAudio `module-null-sink` + `ffmpeg -f pulse`.
 */
export async function captureHeadlessClip(
  input: HeadlessCaptureInput,
): Promise<HeadlessCaptureResult> {
  const logger = input.logger ?? defaultLogger;
  const spec = RENDER_TIER_SPECS[input.tier];
  const ffmpegPath = input.ffmpegPath ?? "ffmpeg";
  const safePresetCfg = buildSafePresetCfgContent(input.presetCfg);
  const { jumpSec, actualLeadInSec } = computeIntegerDemoJumpWindow(
    input.startSec,
  );
  const clipDurationSec = Math.max(1, input.endSec - input.startSec);
  const captureDurationSec = Math.max(1, input.endSec - jumpSec);
  const povStepOffset = Math.max(0, Math.floor(input.povStepOffset ?? 0));

  const hasSndQfLib = existsSync(
    join(input.warforkClientDir, "libs", "libsnd_qf_x86_64.so"),
  );
  const { clientDir: passAClientDir, hasOpenAlLoopback } =
    await preparePatchedClientDir(input.warforkClientDir, input.scratchDir);
  const hasNativeAviAudio = hasOpenAlLoopback || hasSndQfLib;

  const { homeDir, homeBasewfDir, demosDir } = await prepareJobHomeBasewf(
    input.scratchDir,
    input.clipAssetsDir,
  );
  const demoName = "clip_job.wfdz22";
  await linkOrCopyDemo(input.demoFilePath, join(demosDir, demoName));

  let xvfbProc: ChildProcess | null = null;
  let pulseProc: ChildProcess | null = null;
  let audioRecProc: ChildProcess | null = null;
  let session: HeadlessWarforkSession | null = null;

  try {
    await input.onProgress?.(15, "rendering_video");
    const xvfb = await startXvfb(input.xvfbDisplay, spec.width, spec.height);
    xvfbProc = xvfb.proc;
    const activeDisplay = xvfb.display;

    // Pass A: Offline demoavi video capture (and native loopback audio when available)
    session = new HeadlessWarforkSession({
      clientDir: passAClientDir,
      homeDir,
      homeBasewfDir,
      display: activeDisplay,
      width: spec.width,
      height: spec.height,
      presetCfgContent: safePresetCfg,
      extraCliArgs: hasOpenAlLoopback
        ? ["+set", "s_openAL_loopback", "1"]
        : [],
      extraCvars: {
        cl_demoavi_fps: String(spec.fps),
        cl_demoavi_video: "1",
        cl_demoavi_audio: hasNativeAviAudio ? "1" : "0",
        r_screenshot_format: "2",
        ...(hasOpenAlLoopback ? { s_openAL_loopback: "1" } : {}),
        ...(hasNativeAviAudio ? { s_volume: "1", s_musicvolume: "0" } : {}),
        ...(hasSndQfLib && !hasOpenAlLoopback ? { s_module: "1" } : {}),
      },
      extraEnv: hasOpenAlLoopback
        ? {}
        : {
            ALSOFT_DRIVERS: "null",
          },
      timeoutMs: spec.timeoutMs,
    });

    await session.launch();

    await session.loadDemo(demoName);
    await session.lockMultipov(povStepOffset);

    // Confirm Warfork is actively accepting F8 triggers BEFORE issuing the
    // `demojump + wait + demoavi` sequence so CL_LatchedDemoJump completes
    // before frame 1 and audio sample 0 start recording.
    await session.runCommands([], {
      timeoutMs: 15_000,
      label: "pre-demoavi ping",
      retryable: true,
      retryIntervalMs: 1000,
    });

    const aviRootDir = join(homeBasewfDir, "avi");
    const passAStartMs = Date.now();
    const jumpMmss = formatDemoJumpTime(jumpSec);
    await session.runCommands(
      [`demojump ${jumpMmss}`, "wait", "wait", "demoavi"],
      {
        timeoutMs: 25_000,
        label: `demojump ${jumpMmss} + wait + wait + start demoavi`,
        retryable: false,
      },
    );

    const getCaptureFps = (): number =>
      resolveEffectiveCaptureFps(session?.adjustedDemoAviFps, spec.fps);
    const getTargetFrames = (): number =>
      Math.ceil(captureDurationSec * getCaptureFps());

    const PASS_A_STALL_TIMEOUT_MS = 90_000;
    const passADeadline =
      input.deadlineMs !== undefined
        ? Math.min(input.deadlineMs, Date.now() + spec.timeoutMs)
        : Date.now() + spec.timeoutMs;
    let lastReportedPct = 15;
    let aviOutput = discoverDemoAviOutput(aviRootDir);
    let cachedFrameDir = aviOutput.frameDir;
    let lastFrameCount = aviOutput.frameCount;
    let lastFrameProgressMs = Date.now();

    while (
      lastFrameCount < getTargetFrames() &&
      !session.demoCompleted
    ) {
      if (session.hasExited) {
        const tail = session.getRecentConsoleLines(15).join(" | ");
        throw new Error(
          `Pass A warfork.x86_64 exited unexpectedly (${session.exitReason}) at ${lastFrameCount}/${getTargetFrames()} frames${tail ? ` [console tail: ${tail}]` : ""}.`,
        );
      }
      const targetFrames = getTargetFrames();
      const nowMs = Date.now();
      if (nowMs > passADeadline) {
        throw new Error(
          `Pass A demoavi timed out after ${Math.round(spec.timeoutMs / 1000)}s (captured ${lastFrameCount}/${targetFrames} frames).`,
        );
      }
      if (nowMs - lastFrameProgressMs > PASS_A_STALL_TIMEOUT_MS) {
        const tail = session.getRecentConsoleLines(15).join(" | ");
        throw new Error(
          `Pass A demoavi stalled at ${lastFrameCount}/${targetFrames} frames for ${Math.round(PASS_A_STALL_TIMEOUT_MS / 1000)}s${tail ? ` [console tail: ${tail}]` : ""}.`,
        );
      }
      await delay(1000);
      let currentFrameCount: number;
      if (cachedFrameDir) {
        currentFrameCount = await countAviFramesAsync(cachedFrameDir);
      } else {
        aviOutput = discoverDemoAviOutput(aviRootDir);
        cachedFrameDir = aviOutput.frameDir;
        currentFrameCount = aviOutput.frameCount;
      }
      if (currentFrameCount > lastFrameCount) {
        lastFrameCount = currentFrameCount;
        lastFrameProgressMs = Date.now();
      }
      const pct = Math.min(
        60,
        15 +
          Math.round(
            (lastFrameCount / Math.max(1, getTargetFrames())) * 45,
          ),
      );
      if (pct >= lastReportedPct + 5) {
        lastReportedPct = pct;
        await input.onProgress?.(pct, "rendering_video");
      }
    }

    const captureFps = getCaptureFps();
    const targetFrames = getTargetFrames();
    const passAElapsedSec =
      Math.round(((Date.now() - passAStartMs) / 1000) * 100) / 100;

    await session
      .runCommands(["demoavi"], {
        timeoutMs: 20_000,
        label: "stop demoavi",
        retryable: false,
      })
      .catch(() => {});
    await session.shutdown();
    session = null;

    aviOutput = discoverDemoAviOutput(aviRootDir);
    logger.info("clip_pass_a_complete", {
      tier: input.tier,
      frameCount: aviOutput.frameCount,
      targetFrames,
      captureFps,
      elapsedSec: passAElapsedSec,
      effectiveRenderFps:
        passAElapsedSec > 0
          ? Math.round((aviOutput.frameCount / passAElapsedSec) * 100) / 100
          : 0,
    });
    if (!aviOutput.framePattern || aviOutput.frameCount < 10) {
      throw new Error(
        `Warfork demoavi produced insufficient frames (${aviOutput.frameCount}) in ${aviRootDir}.`,
      );
    }

    // Check whether Pass A produced a valid non-silent native .wav
    let nativeWavSizeBytes = 0;
    let nativeWavMeanDb: number | null = null;
    if (aviOutput.wavPath && existsSync(aviOutput.wavPath)) {
      nativeWavSizeBytes = statSync(aviOutput.wavPath).size;
      if (nativeWavSizeBytes > 44) {
        const vol = await measureAudioMeanVolumeDb(aviOutput.wavPath, {
          ffmpegPath,
        }).catch(() => ({ meanVolumeDb: null, maxVolumeDb: null }));
        nativeWavMeanDb = vol.meanVolumeDb;
      }
    }

    const audioStrategy = detectAudioCaptureStrategy({
      hasNativeAviAudio,
      nativeWavPath: aviOutput.wavPath,
      nativeWavSizeBytes,
      nativeWavMeanDb,
    });

    let finalAudioPath: string;
    let audioLeadInSec = actualLeadInSec;

    if (audioStrategy === "native_demoavi_wav" && aviOutput.wavPath) {
      finalAudioPath = aviOutput.wavPath;
      logger.info("clip_audio_native_demoavi_wav", {
        wavPath: finalAudioPath,
        meanVolumeDb: nativeWavMeanDb,
      });
    } else {
      // Pass B: Lightweight 320x240 PulseAudio null-sink OpenAL audio capture
      await input.onProgress?.(65, "capturing_audio");
      const pulse = await startIsolatedPulseAudio(input.scratchDir);
      pulseProc = pulse.proc;

      // Clean avi dir is NOT touched — keep Pass A frames intact; use separate home for Pass B
      const audioScratchDir = join(input.scratchDir, "audio-pass");
      const audioPrep = await prepareJobHomeBasewf(
        audioScratchDir,
        input.clipAssetsDir,
      );
      await linkOrCopyDemo(input.demoFilePath, join(audioPrep.demosDir, demoName));

      session = new HeadlessWarforkSession({
        clientDir: input.warforkClientDir,
        homeDir: audioPrep.homeDir,
        homeBasewfDir: audioPrep.homeBasewfDir,
        display: activeDisplay,
        width: 320,
        height: 240,
        presetCfgContent: safePresetCfg,
        extraCvars: {
          r_picmip: "16",
          r_skymip: "16",
          r_fastsky: "1",
          r_drawflat: "1",
          r_dynamiclight: "0",
          r_detailtextures: "0",
          r_portalmaps: "0",
          r_lighting_deluxemapping: "0",
          r_lighting_specular: "0",
          r_lighting_maxglsldlights: "0",
          r_offsetmapping: "0",
          r_offsetmapping_reliefmapping: "0",
          r_shadows: "0",
          r_shadows_pcf: "0",
          r_fxaa: "0",
          r_soft_particles: "0",
          cg_shadows: "0",
          cg_outlineModels: "0",
          cg_outlinePlayers: "0",
          s_volume: "1",
          s_musicvolume: "0",
          s_openAL_loopback: "0",
          cl_demoavi_video: "0",
          cl_demoavi_audio: "0",
        },
        extraEnv: {
          ...pulse.env,
          ALSOFT_DRIVERS: "pulse",
        },
        timeoutMs: Math.max(120_000, captureDurationSec * 3000),
      });

      await session.launch();
      await session.loadDemo(demoName);
      await session.lockMultipov(povStepOffset);

      await session.runCommands([], {
        timeoutMs: 15_000,
        label: "pre-audio-jump ping",
        retryable: true,
        retryIntervalMs: 1000,
      });

      finalAudioPath = join(input.scratchDir, "audio_pass.wav");
      if (input.deadlineMs !== undefined && Date.now() >= input.deadlineMs) {
        throw new Error(
          "Watchdog deadline already elapsed before Pass B audio capture.",
        );
      }

      const audioRecStartMs = Date.now();
      audioRecProc = spawn(
        ffmpegPath,
        [
          "-y",
          "-hide_banner",
          "-f",
          "pulse",
          "-i",
          "wf_clip_sink.monitor",
          "-ar",
          "48000",
          "-ac",
          "2",
          "-c:a",
          "pcm_s16le",
          finalAudioPath,
        ],
        {
          env: buildSanitizedChildEnv(pulse.env),
          stdio: "ignore",
        },
      );
      let audioRecSpawnErr: Error | null = null;
      audioRecProc.once("error", (err) => {
        audioRecSpawnErr = err;
      });

      await delay(150);
      if (audioRecSpawnErr) {
        throw new Error(
          `Pass B ffmpeg audio recorder failed to spawn: ${(audioRecSpawnErr as Error).message}`,
        );
      }
      await session.jumpTo(jumpSec, 0);
      const jumpDoneMs = Date.now();
      const audioPreJumpSec = Math.max(0, (jumpDoneMs - audioRecStartMs) / 1000);
      audioLeadInSec = Math.round((actualLeadInSec + audioPreJumpSec) * 1000) / 1000;

      const waitMs = Math.ceil((captureDurationSec + 0.8) * 1000);
      const audioDeadline =
        input.deadlineMs !== undefined
          ? Math.min(input.deadlineMs, Date.now() + waitMs)
          : Date.now() + waitMs;
      while (Date.now() < audioDeadline && !session.demoCompleted) {
        if (audioRecSpawnErr) {
          throw new Error(
            `Pass B ffmpeg audio recorder error: ${(audioRecSpawnErr as Error).message}`,
          );
        }
        if (session.hasExited) {
          throw new Error(
            `Pass B warfork.x86_64 exited unexpectedly during audio capture (${session.exitReason}).`,
          );
        }
        if (audioRecProc && audioRecProc.exitCode !== null) {
          throw new Error(
            `Pass B ffmpeg audio recorder exited early with code ${audioRecProc.exitCode}.`,
          );
        }
        await delay(200);
      }
      if (
        input.deadlineMs !== undefined &&
        Date.now() >= input.deadlineMs &&
        !session.demoCompleted
      ) {
        throw new Error(
          "Watchdog deadline exceeded during Pass B audio capture.",
        );
      }

      // Send SIGINT so FFmpeg flushes and finalizes the WAV RIFF header cleanly
      if (audioRecProc && audioRecProc.exitCode === null) {
        audioRecProc.kill("SIGINT");
        await Promise.race([
          new Promise<void>((resolve) =>
            audioRecProc?.once("exit", () => resolve()),
          ),
          delay(5000),
        ]);
      }
      await killChildProcess(audioRecProc);
      audioRecProc = null;

      await session.shutdown();
      session = null;

      await rm(audioScratchDir, { recursive: true, force: true }).catch(() => {});

      if (!existsSync(finalAudioPath) || statSync(finalAudioPath).size <= 44) {
        throw new Error(
          `PulseAudio Pass B failed to produce a valid WAV file at "${finalAudioPath}".`,
        );
      }
    }

    return {
      videoInputPattern: aviOutput.framePattern,
      frameCount: aviOutput.frameCount,
      firstFrameNumber: aviOutput.firstFrameNumber,
      captureFps,
      audioPath: finalAudioPath,
      audioStrategy,
      jumpSec,
      actualLeadInSec,
      audioLeadInSec,
      clipDurationSec,
    };
  } finally {
    if (session) {
      await session.shutdown().catch(() => {});
    }
    await killChildProcess(audioRecProc);
    await killChildProcess(pulseProc);
    await killChildProcess(xvfbProc);
  }
}
