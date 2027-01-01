import {
  externalVodUrlSchema,
  type CompetitionStatus,
  type CompetitionType,
  type CupBestOfRules,
  type CupCeremonialDmStatus,
  type CupFormat,
  type CupGrandFinalMode,
  type CupMatchGameSource,
  type CupMatchStatus,
  type CupRegistrationStatus,
  type CupVetoMode,
  type CupVetoVenue,
  type CupVodStatus,
} from "@warfork-ranked/shared";

export const COMPETITION_NOTICE_MESSAGES = {
  registered: "You are registered for this cup.",
  waitlisted: "This cup is currently full — you have been added to the waitlist.",
  withdrawn: "You have withdrawn from this cup.",
  checked_in: "You are checked in. Good luck!",
  already_registered: "You are already registered for this cup.",
  already_checked_in: "You are already checked in for this cup.",
} as const;

export type CompetitionNoticeCode = keyof typeof COMPETITION_NOTICE_MESSAGES;

export const COMPETITION_ERROR_MESSAGES = {
  banned: "Your account is currently banned and cannot register or check in.",
  account_merged:
    "This Steam account has been merged into a primary account. Please sign in with your primary Steam account to register.",
  closed: "Registration is not currently open for this cup.",
  check_in_closed: "Check-in is not currently open for this cup.",
  not_registered: "Register for this cup before checking in.",
  disqualified: "You have been disqualified from this competition.",
  bracket_locked: "Changes are closed because the bracket has already been generated.",
  not_found: "This competition could not be found.",
  invalid_action: "Invalid competition action.",
  invalid_csrf: "Your session expired. Refresh the page and try again.",
  auth_required: "Sign in with Steam first.",
  server_error: "Something went wrong. Please try again.",
} as const;

export type CompetitionErrorCode = keyof typeof COMPETITION_ERROR_MESSAGES;

export function resolveCompetitionNotice(
  raw: string | null | undefined,
): string | null {
  if (!raw || !Object.prototype.hasOwnProperty.call(COMPETITION_NOTICE_MESSAGES, raw)) {
    return null;
  }
  return COMPETITION_NOTICE_MESSAGES[raw as CompetitionNoticeCode];
}

export function resolveCompetitionError(
  raw: string | null | undefined,
): string | null {
  if (!raw || !Object.prototype.hasOwnProperty.call(COMPETITION_ERROR_MESSAGES, raw)) {
    return null;
  }
  return COMPETITION_ERROR_MESSAGES[raw as CompetitionErrorCode];
}

const COMPETITION_TYPE_LABELS: Readonly<Record<string, string>> = {
  cup: "Cup",
  ladder: "Ladder",
  showmatch: "Showmatch",
  league: "League",
};

export function getCompetitionTypeLabel(type: CompetitionType | string): string {
  return COMPETITION_TYPE_LABELS[type] ?? type;
}

const COMPETITION_STATUS_LABELS: Readonly<Record<CompetitionStatus, string>> = {
  draft: "Draft",
  registration: "Registration Open",
  check_in: "Check-In Open",
  check_in_closed: "Check-In Closed",
  ceremonial_dm: "Ceremonial DM",
  in_progress: "Live",
  completed: "Completed",
  cancelled: "Cancelled",
};

export function getCompetitionStatusLabel(status: CompetitionStatus | string): string {
  return (
    COMPETITION_STATUS_LABELS[status as CompetitionStatus] ?? status
  );
}

const CUP_FORMAT_LABELS: Readonly<Record<CupFormat, string>> = {
  single_elim: "Single Elim",
  double_elim: "Double Elim",
};

export function getCupFormatLabel(format: CupFormat | string): string {
  return CUP_FORMAT_LABELS[format as CupFormat] ?? format;
}

const GRAND_FINAL_MODE_LABELS: Readonly<Record<CupGrandFinalMode, string>> = {
  bracket_reset: "Bracket Reset (GF-1 + GF-2)",
  upper_advantage: "1-Map Advantage (UB starts 1–0)",
};

export function getGrandFinalModeLabel(mode: CupGrandFinalMode | string): string {
  return GRAND_FINAL_MODE_LABELS[mode as CupGrandFinalMode] ?? mode;
}

const VETO_MODE_LABELS: Readonly<Record<CupVetoMode, string>> = {
  none: "None",
  ban_first: "Ban-First (Ban→Pick)",
  pick_first: "Pick-First (Pick→Ban)",
};

export function getVetoModeLabel(mode: CupVetoMode | string): string {
  return VETO_MODE_LABELS[mode as CupVetoMode] ?? mode;
}

const VETO_VENUE_LABELS: Readonly<Record<CupVetoVenue, string>> = {
  either: "Either (Discord or In-Game)",
  discord_only: "Discord Only",
  ingame_only: "In-Game Only",
};

export function getVetoVenueLabel(venue: CupVetoVenue | string): string {
  return VETO_VENUE_LABELS[venue as CupVetoVenue] ?? venue;
}

const VETO_RECORDED_VENUE_LABELS: Readonly<Record<string, string>> = {
  discord: "Discord",
  ingame: "In-Game",
  manual: "Manual Override",
};

export function getVetoRecordedVenueLabel(venue: string | null | undefined): string {
  if (!venue) return "Pending";
  return VETO_RECORDED_VENUE_LABELS[venue] ?? venue;
}

const CEREMONIAL_DM_STATUS_LABELS: Readonly<Record<CupCeremonialDmStatus, string>> = {
  pending: "Pending",
  provisioned: "Server Ready",
  in_progress: "Live",
  completed: "Completed",
  skipped: "Skipped",
};

export function getCeremonialDmStatusLabel(
  status: CupCeremonialDmStatus | string,
): string {
  return CEREMONIAL_DM_STATUS_LABELS[status as CupCeremonialDmStatus] ?? status;
}

const REGISTRATION_STATUS_LABELS: Readonly<Record<CupRegistrationStatus, string>> = {
  registered: "Registered",
  waitlisted: "Waitlisted",
  checked_in: "Checked In",
  no_show: "No-Show",
  withdrawn: "Withdrawn",
  disqualified: "Disqualified",
};

export function getRegistrationStatusLabel(
  status: CupRegistrationStatus | string,
): string {
  return REGISTRATION_STATUS_LABELS[status as CupRegistrationStatus] ?? status;
}

const MATCH_STATUS_LABELS: Readonly<Record<CupMatchStatus, string>> = {
  pending: "Pending",
  ready: "Ready",
  in_progress: "Live",
  completed: "Final",
  bye: "BYE",
};

export function getMatchStatusLabel(status: CupMatchStatus | string): string {
  return MATCH_STATUS_LABELS[status as CupMatchStatus] ?? status;
}

const GAME_SOURCE_LABELS: Readonly<Record<CupMatchGameSource, string>> = {
  auto_pulled: "Auto",
  manual_linked: "Linked",
  manual_score: "Manual",
};

export function getGameSourceLabel(source: CupMatchGameSource | string): string {
  return GAME_SOURCE_LABELS[source as CupMatchGameSource] ?? source;
}

const VOD_STATUS_LABELS: Readonly<Record<CupVodStatus, string>> = {
  queued: "Queued",
  rendering: "Rendering",
  ready: "Ready",
  failed: "Failed",
  expired: "Expired",
  cancelled: "Cancelled",
};

export function getVodStatusLabel(status: CupVodStatus | string): string {
  return VOD_STATUS_LABELS[status as CupVodStatus] ?? status;
}

export function getSafeExternalVodHref(
  raw: string | null | undefined,
): string | null {
  if (!raw) {
    return null;
  }
  const parsed = externalVodUrlSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function formatBestOfSummary(
  format: CupFormat,
  rules: CupBestOfRules,
  grandFinalMode: CupGrandFinalMode = "bracket_reset",
): string {
  const parts: string[] = [`Default Bo${rules.defaultBestOf}`];
  if (rules.quarterFinals) parts.push(`QF Bo${rules.quarterFinals}`);
  if (format === "single_elim") {
    if (rules.semiFinals) parts.push(`SF Bo${rules.semiFinals}`);
    if (rules.thirdPlace) parts.push(`3rd Bo${rules.thirdPlace}`);
    if (rules.grandFinal) parts.push(`Final Bo${rules.grandFinal}`);
  } else {
    if (rules.winnersSemiFinals) parts.push(`WSF Bo${rules.winnersSemiFinals}`);
    if (rules.winnersFinal) parts.push(`WF Bo${rules.winnersFinal}`);
    if (rules.losersEarly) parts.push(`L Early Bo${rules.losersEarly}`);
    if (rules.losersSemiFinal) parts.push(`LSF Bo${rules.losersSemiFinal}`);
    if (rules.losersFinal) parts.push(`LF Bo${rules.losersFinal}`);
    if (rules.grandFinal) parts.push(`GF Bo${rules.grandFinal}`);
    if (grandFinalMode === "upper_advantage") {
      parts.push("1–0 UB Adv");
    } else if (rules.grandFinalReset) {
      parts.push(`Reset Bo${rules.grandFinalReset}`);
    }
  }
  return parts.join(" · ");
}

export function formatExpiryCountdown(expiresAt: Date | string | null): string {
  if (!expiresAt) return "";
  const dt = typeof expiresAt === "string" ? new Date(expiresAt) : expiresAt;
  const ms = dt.getTime() - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "expired";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `expires in ${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `expires in ${days}d ${hours % 24}h`;
  return `expires in ${hours}h ${mins % 60}m`;
}
