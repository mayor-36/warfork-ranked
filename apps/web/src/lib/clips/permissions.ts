import {
  CLIP_EXPORT_TIERS,
  CLIP_JOB_PRIORITIES,
  type ClipExportTier,
} from "@warfork-ranked/shared";

export const DEFAULT_DAILY_EXPORT_LIMIT = 10;
export const MAX_ACTIVE_EXPORTS_PER_USER = 3;

export interface ClipViewer {
  steamId: string;
  isAdmin: boolean;
}

export interface ClipPermissionRecord {
  allowedExportTiers: readonly string[];
  canExportAnyClip: boolean;
  dailyExportLimit: number | null;
}

export interface ClipOwnership {
  creatorSteamId: string;
  povSteamId: string;
}

export function isClipOwner(
  viewer: ClipViewer | null,
  clip: ClipOwnership,
): boolean {
  if (!viewer) {
    return false;
  }
  return (
    viewer.steamId === clip.creatorSteamId || viewer.steamId === clip.povSteamId
  );
}

export function canEditClipTiming(
  viewer: ClipViewer | null,
  clip: ClipOwnership,
): boolean {
  if (!viewer) {
    return false;
  }
  return viewer.isAdmin || isClipOwner(viewer, clip);
}

export const canDeleteClip = canEditClipTiming;
export const canHideClip = canEditClipTiming;

export function getAllowedExportTiers(
  viewer: ClipViewer | null,
  clip: ClipOwnership,
  perm: ClipPermissionRecord | null | undefined,
): ClipExportTier[] {
  if (!viewer) {
    return [];
  }
  if (viewer.isAdmin) {
    return [...CLIP_EXPORT_TIERS];
  }
  if (!perm) {
    return [];
  }
  if (!perm.canExportAnyClip && !isClipOwner(viewer, clip)) {
    return [];
  }
  const granted = new Set(perm.allowedExportTiers);
  return CLIP_EXPORT_TIERS.filter((tier) => granted.has(tier));
}

export function canViewClipEditor(
  viewer: ClipViewer | null,
  clip: ClipOwnership,
  perm: ClipPermissionRecord | null | undefined,
): boolean {
  return (
    canEditClipTiming(viewer, clip) ||
    getAllowedExportTiers(viewer, clip, perm).length > 0
  );
}

export type ExportQuotaResult =
  | { ok: true }
  | { ok: false; error: string };

export function evaluateExportQuota(params: {
  isAdmin: boolean;
  activeCount: number;
  dailyCount: number;
  dailyLimit: number | null;
}): ExportQuotaResult {
  if (params.activeCount >= MAX_ACTIVE_EXPORTS_PER_USER) {
    return {
      ok: false,
      error: `You already have ${MAX_ACTIVE_EXPORTS_PER_USER} exports queued or rendering. Wait for one to finish.`,
    };
  }
  if (!params.isAdmin) {
    const limit = params.dailyLimit ?? DEFAULT_DAILY_EXPORT_LIMIT;
    if (params.dailyCount >= limit) {
      return {
        ok: false,
        error: `Daily export limit reached (${limit} per 24 hours).`,
      };
    }
  }
  return { ok: true };
}

export function exportJobPriority(tier: ClipExportTier): number {
  switch (tier) {
    case "1080p60":
      return CLIP_JOB_PRIORITIES.export1080p60;
    case "1440p60":
      return CLIP_JOB_PRIORITIES.export1440p60;
    case "2160p60":
      return CLIP_JOB_PRIORITIES.export2160p60;
  }
}
