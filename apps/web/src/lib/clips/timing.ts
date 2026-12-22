import { clipTimingUpdateSchema } from "@warfork-ranked/shared";

const PLAIN_SECONDS_REGEX = /^\d{1,5}(\.\d{1,3})?$/;
const CLOCK_REGEX = /^(\d{1,3}):([0-5]\d)(\.\d{1,3})?$/;

/** Parses `SS(.fff)` or `M:SS(.fff)` into seconds; returns null when malformed. */
export function parseClipTimeInput(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") {
    return null;
  }
  const value = raw.trim();
  if (PLAIN_SECONDS_REGEX.test(value)) {
    return Number.parseFloat(value);
  }
  const match = CLOCK_REGEX.exec(value);
  if (match) {
    const minutes = Number.parseInt(match[1]!, 10);
    const seconds = Number.parseInt(match[2]!, 10);
    const fraction = match[3] ? Number.parseFloat(`0${match[3]}`) : 0;
    return minutes * 60 + seconds + fraction;
  }
  return null;
}

/** Formats seconds as `M:SS.s` (one decimal). */
export function formatClipTime(sec: number): string {
  const safe = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  const tenths = Math.round(safe * 10);
  const minutes = Math.floor(tenths / 600);
  const rem = tenths - minutes * 600;
  const seconds = Math.floor(rem / 10);
  const frac = rem % 10;
  return `${minutes}:${String(seconds).padStart(2, "0")}.${frac}`;
}

export type NormalizedClipTiming =
  | { ok: true; startSec: number; endSec: number }
  | { ok: false; error: string };

export function normalizeClipTiming(params: {
  startSec: number;
  endSec: number;
  demoDurationSec: number;
}): NormalizedClipTiming {
  const round = (n: number): number => Math.round(n * 10) / 10;
  if (
    !Number.isFinite(params.startSec) ||
    !Number.isFinite(params.endSec) ||
    !Number.isFinite(params.demoDurationSec)
  ) {
    return { ok: false, error: "Invalid start or end time." };
  }
  const startSec = round(params.startSec);
  let endSec = round(params.endSec);
  if (startSec < 0) {
    return { ok: false, error: "Start time cannot be negative." };
  }
  if (endSec > params.demoDurationSec + 0.05) {
    return { ok: false, error: "End time is past the end of the demo." };
  }
  endSec = Math.min(endSec, round(params.demoDurationSec));
  const parsed = clipTimingUpdateSchema.safeParse({ startSec, endSec });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid clip timing.",
    };
  }
  return { ok: true, startSec, endSec };
}
