import type { DemoEvent, DemoKillEvent, ParsedDemo } from "./demoParser.js";
import type {
  ClipCapturedKill,
  ClipFramingSource,
  ClipMarkerEntry,
  ClipNearbyEvent,
} from "./schemas.js";

export const DEFAULT_LOOKBACK_SEC = 30;
export const EXTENDED_LOOKBACK_SEC = 90;
export const FORWARD_SKEW_SEC = 2;
export const PRE_ROLL_SEC = 5;
export const LEAD_IN_SEC = 2;
export const POST_KILL_SEC = 3;
export const FALLBACK_PRE_ROLL_SEC = 20;
export const MERGE_GAP_SEC = 5;
export const NEARBY_WINDOW_SEC = 60;
export const MAX_CLIP_DURATION_SEC = 60;

const SOURCE_PRIORITY: Readonly<Record<ClipFramingSource, number>> = {
  demo_kills: 3,
  demo_kills_extended: 2,
  timestamp_fallback: 1,
};

export interface FrameClipInput {
  matchId: number;
  creatorSteamId: string;
  povSteamId: string;
  povClientNum?: number;
  /** Demo-time marker in seconds (use `resolveBookmarkDemoSec` for match-elapsed timestamps). */
  markerSec: number;
  /** Original match-elapsed timestamp recorded in-game (optional, defaults to `markerSec`). */
  timestampSeconds?: number;
  killCount?: number;
  clientNum?: number;
  targetClientNum?: number;
  parsedDemo: Pick<ParsedDemo, "header" | "fightStartSec" | "lastDemoSec" | "events">;
}

export interface FramedClip {
  clipKey: string;
  matchId: number;
  creatorSteamId: string;
  povSteamId: string;
  povClientNum: number | null;
  demoDurationSec: number;
  fightStartSec: number | null;
  markerSec: number;
  killCount: number;
  markers: ClipMarkerEntry[];
  source: ClipFramingSource;
  primaryWeapon: string | null;
  capturedKills: ClipCapturedKill[];
  nearbyEvents: ClipNearbyEvent[];
  autoStartSec: number;
  autoEndSec: number;
  startSec: number;
  endSec: number;
}

export interface DemoJumpWindow {
  jumpSec: number;
  actualLeadInSec: number;
}

function roundSec(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Converts a match-elapsed `clip` timestamp (seconds since `FIGHT!`) into
 * demo-time seconds, accounting for the pre-match countdown recorded by
 * `g_autorecord` (`fightStartSec`).
 */
export function resolveBookmarkDemoSec(
  timestampSeconds: number,
  fightStartSec: number | null,
  durationSec: number,
): number {
  const safeDuration = Math.max(0, durationSec);
  const offset = fightStartSec !== null && fightStartSec >= 0 ? fightStartSec : 0;
  return roundSec(clamp(offset + Math.max(0, timestampSeconds), 0, safeDuration));
}

/**
 * Computes the `demojump` target and the exact lead-in seconds to trim in FFmpeg
 * so `demojump`/countdown overlays are completely removed from the final clip.
 */
export function computeDemoJumpWindow(
  startSec: number,
  leadInSec: number = LEAD_IN_SEC,
): DemoJumpWindow {
  const safeStart = Math.max(0, startSec);
  const safeLead = Math.max(0, leadInSec);
  const jumpSec = roundSec(Math.max(0, safeStart - safeLead));
  const actualLeadInSec = roundSec(safeStart - jumpSec);
  return { jumpSec, actualLeadInSec };
}

/**
 * Builds the deterministic idempotency key `{matchId}:{povSteamId}:{markerSec}`.
 */
export function buildClipKey(
  matchId: number,
  povSteamId: string,
  markerSec: number,
): string {
  return `${matchId}:${povSteamId}:${roundSec(markerSec)}`;
}

function formatNearbyEvent(ev: DemoEvent): ClipNearbyEvent | null {
  if (ev.type === "user_kill") {
    return {
      type: "user_kill",
      demoSec: ev.demoSec,
      mod: ev.mod,
      weapon: ev.weapon,
      victim: ev.victim,
    };
  }
  if (ev.type === "user_death") {
    return {
      type: "user_death",
      demoSec: ev.demoSec,
      mod: ev.mod,
      weapon: ev.weapon,
      attacker: ev.attacker,
    };
  }
  if (ev.type === "user_suicide") {
    return {
      type: "user_suicide",
      demoSec: ev.demoSec,
      mod: ev.mod,
      weapon: ev.weapon,
    };
  }
  if (ev.type === "award") {
    return {
      type: "award",
      demoSec: ev.demoSec,
      text: ev.text,
    };
  }
  return null;
}

/**
 * Frames a single in-game `clip` bookmark against parsed multipov demo events:
 * - Anchor kill lookup: 30s default -> 90s extended -> timestamp fallback.
 * - Exact `killCount` (1..5) backwards selection with NO auto-chaining and
 *   NO death-barrier cutoff.
 * - 5s pre-roll, `min(lastKill + 3, max(markerSec, lastKill))` end bound,
 *   `<= 60s` max duration clamp, and `±60s` nearby events capture.
 */
export function frameClipBookmark(input: FrameClipInput): FramedClip {
  const { parsedDemo } = input;
  const headerDuration =
    parsedDemo.header?.duration && parsedDemo.header.duration > 0
      ? parsedDemo.header.duration
      : 0;
  const duration = Math.max(0, headerDuration, parsedDemo.lastDemoSec ?? 0);
  const fightStartSec = parsedDemo.fightStartSec;
  const floorSec = fightStartSec !== null && fightStartSec >= 0 ? fightStartSec : 0;
  const markerSec = roundSec(clamp(input.markerSec, 0, duration));
  const rawKillCount = Number.isFinite(input.killCount)
    ? Number(input.killCount)
    : 1;
  const effectiveKillCount = clamp(Math.floor(rawKillCount), 1, 5);

  const sortedEvents = [...parsedDemo.events].sort(
    (a, b) => a.demoSec - b.demoSec,
  );
  const userKills = sortedEvents.filter(
    (ev): ev is DemoKillEvent =>
      ev.type === "user_kill" &&
      (fightStartSec === null || ev.demoSec >= floorSec),
  );

  // 1. Anchor kill lookup: 30s default -> 90s extended -> timestamp fallback
  let anchorIdx = -1;
  let source: ClipFramingSource = "timestamp_fallback";

  for (let i = 0; i < userKills.length; i++) {
    const t = userKills[i]!.demoSec;
    if (
      t >= markerSec - DEFAULT_LOOKBACK_SEC &&
      t <= markerSec + FORWARD_SKEW_SEC
    ) {
      anchorIdx = i;
    }
  }

  if (anchorIdx !== -1) {
    source = "demo_kills";
  } else {
    for (let i = 0; i < userKills.length; i++) {
      const t = userKills[i]!.demoSec;
      if (
        t >= markerSec - EXTENDED_LOOKBACK_SEC &&
        t <= markerSec + FORWARD_SKEW_SEC
      ) {
        anchorIdx = i;
      }
    }
    if (anchorIdx !== -1) {
      source = "demo_kills_extended";
    }
  }

  // 2. Exact `killCount` backwards selection (NO auto-chaining, NO death-barrier cutoff)
  let selectedKills: DemoKillEvent[] = [];
  let startSec: number;
  let endSec: number;

  if (anchorIdx !== -1) {
    const firstIdx = Math.max(0, anchorIdx - (effectiveKillCount - 1));
    selectedKills = userKills.slice(firstIdx, anchorIdx + 1);

    const firstKill = selectedKills[0]!;
    const lastKill = selectedKills[selectedKills.length - 1]!;

    endSec = roundSec(
      Math.min(
        duration,
        Math.min(
          lastKill.demoSec + POST_KILL_SEC,
          Math.max(markerSec, lastKill.demoSec),
        ),
      ),
    );
    const rawStart = Math.max(floorSec, firstKill.demoSec - PRE_ROLL_SEC);

    if (endSec - rawStart > MAX_CLIP_DURATION_SEC) {
      startSec = roundSec(
        Math.max(floorSec, endSec - MAX_CLIP_DURATION_SEC),
      );
      const retained = selectedKills.filter((k) => k.demoSec >= startSec);
      selectedKills = retained.length > 0 ? retained : [lastKill];
    } else {
      startSec = roundSec(rawStart);
    }

    if (startSec > endSec) {
      startSec = endSec;
    }
  } else {
    startSec = roundSec(Math.max(floorSec, markerSec - FALLBACK_PRE_ROLL_SEC));
    endSec = roundSec(Math.min(duration, Math.max(startSec, markerSec)));
    if (endSec - startSec > MAX_CLIP_DURATION_SEC) {
      startSec = roundSec(Math.max(floorSec, endSec - MAX_CLIP_DURATION_SEC));
    }
  }

  // Ensure a valid >= 1s window whenever the demo itself is at least 1s long
  if (duration >= 1 && endSec - startSec < 1) {
    endSec = roundSec(Math.min(duration, startSec + 1));
    if (endSec - startSec < 1) {
      startSec = roundSec(Math.max(0, endSec - 1));
    }
  }

  const capturedKills: ClipCapturedKill[] = selectedKills.map((k) => ({
    demoSec: k.demoSec,
    mod: k.mod,
    weapon: k.weapon,
    victim: k.victim,
  }));

  const primaryWeapon =
    capturedKills.length > 0
      ? (capturedKills[capturedKills.length - 1]?.weapon ?? null)
      : null;

  // 3. Nearby events capture (±60s spanning both clip window and marker)
  const nearbyMin = Math.min(startSec, markerSec) - NEARBY_WINDOW_SEC;
  const nearbyMax = Math.max(endSec, markerSec) + NEARBY_WINDOW_SEC;
  const nearbyEvents: ClipNearbyEvent[] = [];
  for (const ev of sortedEvents) {
    if (ev.demoSec < nearbyMin || ev.demoSec > nearbyMax) {
      continue;
    }
    const formatted = formatNearbyEvent(ev);
    if (formatted) {
      nearbyEvents.push(formatted);
    }
  }

  const markerEntry: ClipMarkerEntry = {
    timestampSeconds: roundSec(input.timestampSeconds ?? markerSec),
    demoSec: markerSec,
    creatorSteamId: input.creatorSteamId,
    killCount: effectiveKillCount,
    ...(input.clientNum !== undefined ? { clientNum: input.clientNum } : {}),
    ...(input.targetClientNum !== undefined
      ? { targetClientNum: input.targetClientNum }
      : {}),
  };

  return {
    clipKey: buildClipKey(input.matchId, input.povSteamId, markerSec),
    matchId: input.matchId,
    creatorSteamId: input.creatorSteamId,
    povSteamId: input.povSteamId,
    povClientNum:
      input.povClientNum ?? input.targetClientNum ?? input.clientNum ?? null,
    demoDurationSec: duration,
    fightStartSec,
    markerSec,
    killCount: effectiveKillCount,
    markers: [markerEntry],
    source,
    primaryWeapon,
    capturedKills,
    nearbyEvents,
    autoStartSec: startSec,
    autoEndSec: endSec,
    startSec,
    endSec,
  };
}

function dedupAndSortMarkers(list: readonly ClipMarkerEntry[]): ClipMarkerEntry[] {
  const seen = new Map<string, ClipMarkerEntry>();
  for (const m of list) {
    const id = `${m.creatorSteamId}|${m.demoSec}|${m.killCount}`;
    if (!seen.has(id)) {
      seen.set(id, { ...m });
    }
  }
  return [...seen.values()].sort(
    (a, b) =>
      a.demoSec - b.demoSec || a.creatorSteamId.localeCompare(b.creatorSteamId),
  );
}

function dedupAndSortKills(list: readonly ClipCapturedKill[]): ClipCapturedKill[] {
  const seen = new Map<string, ClipCapturedKill>();
  for (const k of list) {
    const id = `${k.demoSec}|${k.mod}|${k.victim}`;
    if (!seen.has(id)) {
      seen.set(id, { ...k });
    }
  }
  return [...seen.values()].sort(
    (a, b) => a.demoSec - b.demoSec || a.victim.localeCompare(b.victim),
  );
}

function dedupAndSortNearbyEvents(
  list: readonly ClipNearbyEvent[],
): ClipNearbyEvent[] {
  const seen = new Map<string, ClipNearbyEvent>();
  for (const e of list) {
    let detail = "";
    if (e.type === "user_kill") detail = e.victim;
    else if (e.type === "user_death") detail = e.attacker;
    else if (e.type === "award") detail = e.text;
    const id = `${e.type}|${e.demoSec}|${detail}`;
    if (!seen.has(id)) {
      seen.set(id, { ...e });
    }
  }
  return [...seen.values()].sort(
    (a, b) => a.demoSec - b.demoSec || a.type.localeCompare(b.type),
  );
}

/**
 * Merges overlapping (or within `mergeGapSec`) framed clips belonging to the
 * SAME POV player, unioning `markers`, `capturedKills`, and `nearbyEvents`
 * while enforcing the `<= 60s` max clip duration clamp.
 * Different POV players' clips are never merged together.
 */
export function mergeOverlappingClips(
  candidates: readonly FramedClip[],
  mergeGapSec: number = MERGE_GAP_SEC,
): FramedClip[] {
  const byPov = new Map<string, FramedClip[]>();
  let unknownCounter = 0;

  for (const clip of candidates) {
    const povKey = clip.povSteamId
      ? `${clip.matchId}:steam:${clip.povSteamId}`
      : clip.povClientNum !== null
        ? `${clip.matchId}:client:${clip.povClientNum}`
        : `${clip.matchId}:unknown:${unknownCounter++}`;
    let group = byPov.get(povKey);
    if (!group) {
      group = [];
      byPov.set(povKey, group);
    }
    group.push(clip);
  }

  const mergedAll: FramedClip[] = [];

  for (const group of byPov.values()) {
    group.sort(
      (a, b) => a.startSec - b.startSec || a.markerSec - b.markerSec,
    );

    const out: FramedClip[] = [];
    for (const next of group) {
      if (out.length === 0) {
        out.push({
          ...next,
          markers: next.markers.map((m) => ({ ...m })),
          capturedKills: next.capturedKills.map((k) => ({ ...k })),
          nearbyEvents: next.nearbyEvents.map((e) => ({ ...e })),
        });
        continue;
      }

      const prev = out[out.length - 1]!;
      if (next.startSec <= prev.endSec + mergeGapSec) {
        const floorSec =
          prev.fightStartSec !== null && prev.fightStartSec >= 0
            ? prev.fightStartSec
            : 0;
        const newEnd = roundSec(Math.max(prev.endSec, next.endSec));
        const rawStart = roundSec(Math.min(prev.startSec, next.startSec));
        const newStart =
          newEnd - rawStart > MAX_CLIP_DURATION_SEC
            ? roundSec(Math.max(floorSec, newEnd - MAX_CLIP_DURATION_SEC))
            : rawStart;

        prev.startSec = newStart;
        prev.endSec = newEnd;
        prev.autoStartSec = newStart;
        prev.autoEndSec = newEnd;

        prev.markers = dedupAndSortMarkers([...prev.markers, ...next.markers]);
        const inWindowMarker = prev.markers.find(
          (m) => m.demoSec >= newStart && m.demoSec <= newEnd,
        );
        const fallbackMarker =
          prev.markers[prev.markers.length - 1]?.demoSec ?? prev.markerSec;
        prev.markerSec = inWindowMarker
          ? inWindowMarker.demoSec
          : roundSec(clamp(fallbackMarker, newStart, newEnd));
        prev.clipKey = buildClipKey(
          prev.matchId,
          prev.povSteamId,
          prev.markerSec,
        );

        const combinedKills = dedupAndSortKills([
          ...prev.capturedKills,
          ...next.capturedKills,
        ]);
        const retainedKills = combinedKills.filter(
          (k) => k.demoSec >= newStart,
        );
        prev.capturedKills =
          retainedKills.length > 0
            ? retainedKills
            : combinedKills.slice(-1);

        prev.killCount = Math.min(
          5,
          Math.max(prev.killCount, next.killCount, prev.capturedKills.length),
        );

        prev.nearbyEvents = dedupAndSortNearbyEvents([
          ...prev.nearbyEvents,
          ...next.nearbyEvents,
        ]);

        if (SOURCE_PRIORITY[next.source] > SOURCE_PRIORITY[prev.source]) {
          prev.source = next.source;
        }

        prev.primaryWeapon =
          prev.capturedKills.length > 0
            ? (prev.capturedKills[prev.capturedKills.length - 1]?.weapon ??
              prev.primaryWeapon)
            : prev.primaryWeapon;
      } else {
        out.push({
          ...next,
          markers: next.markers.map((m) => ({ ...m })),
          capturedKills: next.capturedKills.map((k) => ({ ...k })),
          nearbyEvents: next.nearbyEvents.map((e) => ({ ...e })),
        });
      }
    }

    mergedAll.push(...out);
  }

  mergedAll.sort(
    (a, b) =>
      a.startSec - b.startSec ||
      a.markerSec - b.markerSec ||
      a.povSteamId.localeCompare(b.povSteamId),
  );
  return mergedAll;
}
