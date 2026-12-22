import {
  stripWarforkColors,
  type ClipCapturedKill,
  type ClipNearbyEvent,
} from "@warfork-ranked/shared";

export const TIMELINE_WIDTH = 1000;

export interface TimelineWindow {
  viewStart: number;
  viewEnd: number;
}

export function computeTimelineWindow(params: {
  startSec: number;
  endSec: number;
  markerSec: number;
  demoDurationSec: number;
}): TimelineWindow {
  const viewStart = Math.max(
    0,
    Math.min(params.startSec, params.markerSec) - 60,
  );
  let viewEnd = Math.min(
    params.demoDurationSec,
    Math.max(params.endSec, params.markerSec) + 60,
  );
  if (viewEnd <= viewStart) {
    viewEnd = viewStart + 1;
  }
  return { viewStart, viewEnd };
}

export function secToX(
  sec: number,
  win: TimelineWindow,
  width: number = TIMELINE_WIDTH,
): number {
  const span = win.viewEnd - win.viewStart;
  if (span <= 0) {
    return 0;
  }
  const x = ((sec - win.viewStart) / span) * width;
  return Math.min(width, Math.max(0, x));
}

export type TimelineMarkerKind =
  | "captured_kill"
  | "pov_kill"
  | "death"
  | "suicide"
  | "award"
  | "bookmark";

export interface TimelineMarker {
  kind: TimelineMarkerKind;
  sec: number;
  label: string;
}

export function buildTimelineMarkers(clip: {
  capturedKillsJson: readonly ClipCapturedKill[];
  nearbyEventsJson: readonly ClipNearbyEvent[];
  markersJson: ReadonlyArray<{ demoSec: number }>;
  markerSec: number;
}): TimelineMarker[] {
  const markers: TimelineMarker[] = [];
  const captured = clip.capturedKillsJson ?? [];

  for (const kill of captured) {
    markers.push({
      kind: "captured_kill",
      sec: kill.demoSec,
      label: `Kill: ${stripWarforkColors(kill.victim)} (${kill.weapon})`,
    });
  }

  for (const ev of clip.nearbyEventsJson ?? []) {
    switch (ev.type) {
      case "user_kill": {
        const alreadyCaptured = captured.some(
          (k) => Math.abs(k.demoSec - ev.demoSec) <= 0.05,
        );
        if (!alreadyCaptured) {
          markers.push({
            kind: "pov_kill",
            sec: ev.demoSec,
            label: `Kill: ${stripWarforkColors(ev.victim)} (${ev.weapon})`,
          });
        }
        break;
      }
      case "user_death":
        markers.push({
          kind: "death",
          sec: ev.demoSec,
          label: `Death: ${stripWarforkColors(ev.attacker)} (${ev.weapon})`,
        });
        break;
      case "user_suicide":
        markers.push({
          kind: "suicide",
          sec: ev.demoSec,
          label: `Suicide (${ev.weapon})`,
        });
        break;
      case "award":
        markers.push({
          kind: "award",
          sec: ev.demoSec,
          label: stripWarforkColors(ev.text),
        });
        break;
    }
  }

  const bookmarkSecs: number[] = [];
  for (const m of clip.markersJson ?? []) {
    bookmarkSecs.push(m.demoSec);
  }
  bookmarkSecs.push(clip.markerSec);
  const seen = new Set<number>();
  for (const sec of bookmarkSecs) {
    const key = Math.round(sec * 10);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    markers.push({ kind: "bookmark", sec, label: "clip bookmark" });
  }

  return markers.sort((a, b) => a.sec - b.sec);
}

export function buildTimeTicks(win: TimelineWindow): number[] {
  const span = win.viewEnd - win.viewStart;
  const step = span > 180 ? 30 : 10;
  const ticks: number[] = [];
  const first = Math.ceil(win.viewStart / step) * step;
  for (let t = first; t <= win.viewEnd; t += step) {
    ticks.push(t);
  }
  return ticks;
}
