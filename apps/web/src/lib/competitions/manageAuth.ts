import type { APIContext } from "astro";
import { and, eq, inArray } from "drizzle-orm";
import {
  competitionSlugSchema,
  hasPermission,
  type CompetitionStatus,
} from "@warfork-ranked/shared";
import {
  competitionAdmins,
  competitionHostPermissions,
  competitions,
  type Database,
} from "@warfork-ranked/db";
import { getActivePlayerBan } from "../playerProfileHelpers.js";
import {
  getSessionCookieName,
  parseCookies,
  verifyCsrfToken,
  resolveAdminSession,
  type AuthenticatedAdminSession,
} from "../admin/session.js";
import { formString, redirectWithStatus } from "../admin/pageHelpers.js";
import {
  getAdminDb,
  getDb,
  getPlayerDb,
  withPlayerScope,
  type PlayerDbTransaction,
} from "../db.js";
import { getWebEnv, type WebEnv } from "../env.js";
import {
  hasPlayerSessionCookie,
  resolvePlayerSession,
  verifyPlayerCsrfToken,
  type AuthenticatedPlayerSession,
} from "../playerSession.js";

export type ManageDb = Database | PlayerDbTransaction;

export const ACTIVE_COMPETITION_STATUSES: readonly CompetitionStatus[] = [
  "draft",
  "registration",
  "check_in",
  "check_in_closed",
  "ceremonial_dm",
  "in_progress",
];

export function isActiveCompetitionStatus(status: string): boolean {
  return (ACTIVE_COMPETITION_STATUSES as readonly string[]).includes(status);
}

export const MANAGE_NOTICE_MESSAGES = {
  cup_created: "Draft cup created. Review settings and publish when ready.",
  settings_saved: "Competition settings saved.",
  published: "Cup published — registration is now open.",
  check_in_opened: "Check-in is now open.",
  check_in_closed: "Check-in is now closed. Review the roster and generate the bracket.",
  registration_reopened: "Registration reopened.",
  start_delayed: "Start time updated.",
  bracket_generated: "Bracket generated and locked. Cup is now live!",
  cancelled: "Competition cancelled.",
  roster_updated: "Roster updated.",
  player_added: "Player added to roster.",
  player_checked_in: "Player checked in.",
  player_unchecked_in: "Player moved back to registered.",
  player_removed: "Player removed from roster.",
  player_dq: "Player disqualified.",
  player_reinstated: "Player reinstated.",
  seeds_computed: "Auto-seed ratings applied from OpenSkill ordinal.",
  seeds_saved: "Manual seed order saved.",
  admin_added: "Co-admin added.",
  admin_removed: "Co-admin removed.",
  channel_unbound: "Discord channel unbound.",
  result_saved: "Match result saved and bracket updated.",
  game_unlinked: "Game unlinked and series wins recalculated.",
  walkover_saved: "Walkover recorded and winner advanced.",
  best_of_updated: "Best-of setting updated.",
  external_vod_saved: "External VOD URL updated.",
  provision_requested:
    "Server provisioning requested. The bot listener will assign an available server in this cup's region.",
  vod_queued: "Full-series stitched VOD queued (renders behind highlight clips).",
  vod_cancelled: "VOD render cancelled.",
  ceremonial_dm_started:
    "Ceremonial DM launched. A regional server will be provisioned automatically if enabled.",
  ceremonial_dm_provision_requested:
    "Ceremonial DM server provisioning requested.",
  ceremonial_dm_linked: "Existing DM match linked and Ceremonial DM standings saved.",
  ceremonial_dm_scores_saved: "Manual Ceremonial DM standings saved.",
  ceremonial_dm_skipped: "Ceremonial DM skipped. You can now generate the bracket.",
  dm_seeds_computed:
    "Bracket seeds applied from Ceremonial DM standings (with OpenSkill fallback for no-shows).",
  veto_reset: "Match map veto reset to pending.",
  veto_overridden: "Manual map veto override saved.",
} as const;

export type ManageNoticeCode = keyof typeof MANAGE_NOTICE_MESSAGES;

export const MANAGE_ERROR_MESSAGES = {
  auth_required: "Sign in with Steam to access the organizer console.",
  forbidden: "You do not have permission to access this competition console.",
  host_required:
    "An active organizer permission is required to host competitions. Contact site staff.",
  not_found: "Competition not found.",
  invalid_csrf: "Your session expired. Refresh the page and try again.",
  invalid_input: "Please check your inputs and try again.",
  slug_taken: "That competition slug is already in use.",
  invalid_map: "One or more selected maps are not active Duel maps.",
  max_active_reached:
    "You have reached your maximum number of active competitions.",
  type_not_allowed:
    "Your organizer permission does not allow creating this competition type.",
  invalid_transition: "That lifecycle transition is not allowed from the current status.",
  bracket_locked: "That setting cannot be changed after the bracket has been generated.",
  below_min_players:
    "Fewer than minimum players checked in. Choose Delay Start, Start Anyway, or Cancel.",
  invalid_player: "Enter a valid SteamID64.",
  creator_only: "Only the competition creator or site staff can manage co-admins.",
  cascade_confirm_required:
    "Changing this completed match result affects downstream matches. Confirm the cascade reset below to proceed.",
  match_not_found: "Bracket match not found.",
  linked_match_invalid:
    "The linked match must be an eligible, decisive 1v1 duel between these exact two players.",
  linked_match_used: "That match is already linked to a competition game.",
  game_not_found: "Game record not found.",
  no_vod_sources:
    "At least one game must be linked to a real /matches/[id] record with a demo before rendering a VOD.",
  vod_comp_cap: "This competition already has a queued or rendering VOD.",
  vod_global_cap: "VOD render queue is at global capacity (2 active). Try again shortly.",
  vod_not_found: "VOD job not found.",
  provision_unavailable: "Only ready or in-progress matches with two players can be provisioned.",
  ceremonial_dm_disabled: "Ceremonial DM is not enabled for this cup.",
  ceremonial_dm_not_ready: "Ceremonial DM cannot be modified in the current competition status.",
  linked_dm_invalid: "The linked match must be a Deathmatch (dm) match with at least one human player.",
  linked_dm_used: "That DM match is already linked to another cup's Ceremonial DM.",
  veto_not_enabled: "Map veto is not enabled for this cup.",
  server_error: "Something went wrong. Please try again.",
} as const;

export type ManageErrorCode = keyof typeof MANAGE_ERROR_MESSAGES;

export function resolveManageNotice(raw: string | null | undefined): string | null {
  if (!raw || !Object.prototype.hasOwnProperty.call(MANAGE_NOTICE_MESSAGES, raw)) {
    return null;
  }
  return MANAGE_NOTICE_MESSAGES[raw as ManageNoticeCode];
}

export function resolveManageError(raw: string | null | undefined): string | null {
  if (!raw || !Object.prototype.hasOwnProperty.call(MANAGE_ERROR_MESSAGES, raw)) {
    return null;
  }
  return MANAGE_ERROR_MESSAGES[raw as ManageErrorCode];
}

export type CompetitionManagerAccess =
  | {
      mode: "staff";
      db: Database;
      adminSession: AuthenticatedAdminSession;
      actorSteamId: string;
      csrfToken: string;
      env: WebEnv;
    }
  | {
      mode: "player";
      db: Database;
      playerSession: AuthenticatedPlayerSession;
      actorSteamId: string;
      csrfToken: string;
      env: WebEnv;
    };

export interface HostPermissionRow {
  steamId: string;
  allowedTypes: string[];
  isActive: boolean;
  maxActiveCompetitions: number;
}

export async function runAsCompetitionManager<T>(
  access: CompetitionManagerAccess,
  fn: (tx: ManageDb) => Promise<T>,
): Promise<T> {
  if (access.mode === "staff") {
    return access.db.transaction(async (tx) => fn(tx));
  }
  return withPlayerScope(access.db, access.actorSteamId, async (tx) => fn(tx));
}

export async function resolveCompetitionManagerSession(
  request: Request,
  env: WebEnv = getWebEnv(),
): Promise<CompetitionManagerAccess | null> {
  // Check site staff session first when staff cookie may be present.
  // In production we avoid touching admin DB unnecessarily if no cookie exists.
  const cookies = parseCookies(request.headers.get("cookie"));
  const adminCookieName = getSessionCookieName(env.publicSiteUrl);
  const maybeHasAdminCookie = Boolean(cookies[adminCookieName]);

  if (maybeHasAdminCookie) {
    const adminDb = getAdminDb();
    const adminSession = await resolveAdminSession(adminDb, request, env);
    if (adminSession && hasPermission(adminSession.role, "competitions:manage")) {
      return {
        mode: "staff",
        db: adminDb,
        adminSession,
        actorSteamId: adminSession.steamId,
        csrfToken: adminSession.csrfToken,
        env,
      };
    }
  }

  if (hasPlayerSessionCookie(request, env)) {
    const playerDb = getPlayerDb();
    const playerSession = await resolvePlayerSession(playerDb, request, env);
    if (playerSession) {
      // Never elevate a 7-day player_sessions cookie into warfork_admin staff mode (S4-02);
      // staff privileges strictly require an active, unexpired admin_sessions cookie above.
      return {
        mode: "player",
        db: playerDb,
        playerSession,
        actorSteamId: playerSession.steamId,
        csrfToken: playerSession.csrfToken,
        env,
      };
    }
  }

  return null;
}

export async function resolveViewerManageableCupIds(
  request: Request,
  compIds: readonly number[],
  env: WebEnv = getWebEnv(),
  existingPlayerSession?: AuthenticatedPlayerSession | null,
): Promise<{ isStaff: boolean; manageableIds: Set<number> }> {
  if (compIds.length === 0) {
    return { isStaff: false, manageableIds: new Set() };
  }

  const cookies = parseCookies(request.headers.get("cookie"));
  const adminCookieName = getSessionCookieName(env.publicSiteUrl);
  const maybeHasAdminCookie = Boolean(cookies[adminCookieName]);

  if (maybeHasAdminCookie) {
    const adminDb = getAdminDb();
    const adminSession = await resolveAdminSession(adminDb, request, env);
    if (adminSession && hasPermission(adminSession.role, "competitions:manage")) {
      return { isStaff: true, manageableIds: new Set(compIds) };
    }
  }

  let playerSteamId: string | null = existingPlayerSession?.steamId ?? null;
  if (
    playerSteamId === null &&
    existingPlayerSession === undefined &&
    hasPlayerSessionCookie(request, env)
  ) {
    const playerDb = getPlayerDb();
    const playerSession = await resolvePlayerSession(playerDb, request, env);
    playerSteamId = playerSession?.steamId ?? null;
  }

  if (!playerSteamId) {
    return { isStaff: false, manageableIds: new Set() };
  }

  const db = getDb();
  const [createdRows, coAdminRows] = await Promise.all([
    db
      .select({ id: competitions.id })
      .from(competitions)
      .where(
        and(
          inArray(competitions.id, [...compIds]),
          eq(competitions.createdBySteamId, playerSteamId),
        ),
      ),
    db
      .select({ competitionId: competitionAdmins.competitionId })
      .from(competitionAdmins)
      .where(
        and(
          inArray(competitionAdmins.competitionId, [...compIds]),
          eq(competitionAdmins.steamId, playerSteamId),
        ),
      ),
  ]);

  const manageableIds = new Set<number>();
  for (const row of createdRows) manageableIds.add(row.id);
  for (const row of coAdminRows) manageableIds.add(row.competitionId);
  return { isStaff: false, manageableIds };
}

export function verifyManageFormCsrf(
  access: CompetitionManagerAccess,
  formData: FormData,
): boolean {
  const token = formString(formData, "_csrf");
  if (access.mode === "staff") {
    return verifyCsrfToken(access.adminSession, token);
  }
  return verifyPlayerCsrfToken(access.playerSession, token);
}

export type HostConsoleAuthResult =
  | {
      ok: true;
      access: CompetitionManagerAccess;
      hostPermission: HostPermissionRow | null;
      canCreateCup: boolean;
    }
  | {
      ok: false;
      status: 401 | 403;
      reason: string;
      access: CompetitionManagerAccess | null;
    };

export async function authorizeHostConsole(
  context: Pick<APIContext, "request">,
): Promise<HostConsoleAuthResult> {
  const env = getWebEnv();
  const access = await resolveCompetitionManagerSession(context.request, env);
  if (!access) {
    return {
      ok: false,
      status: 401,
      reason: MANAGE_ERROR_MESSAGES.auth_required,
      access: null,
    };
  }

  if (access.mode === "staff") {
    return {
      ok: true,
      access,
      hostPermission: null,
      canCreateCup: true,
    };
  }

  // Block actively banned players from accessing the organizer console (S4-06)
  const activeBan = await getActivePlayerBan(getDb(), access.actorSteamId);
  if (activeBan) {
    return {
      ok: false,
      status: 403,
      reason: MANAGE_ERROR_MESSAGES.forbidden,
      access,
    };
  }

  const { perm, hasAssignedCups } = await withPlayerScope(
    access.db,
    access.actorSteamId,
    async (tx) => {
      const permRows = await tx
        .select({
          steamId: competitionHostPermissions.steamId,
          allowedTypes: competitionHostPermissions.allowedTypes,
          isActive: competitionHostPermissions.isActive,
          maxActiveCompetitions: competitionHostPermissions.maxActiveCompetitions,
        })
        .from(competitionHostPermissions)
        .where(eq(competitionHostPermissions.steamId, access.actorSteamId))
        .limit(1);

      const foundPerm = permRows[0] ?? null;
      if (foundPerm && foundPerm.isActive) {
        return { perm: foundPerm, hasAssignedCups: false };
      }

      const [coAdminRows, createdRows] = await Promise.all([
        tx
          .select({ competitionId: competitionAdmins.competitionId })
          .from(competitionAdmins)
          .where(eq(competitionAdmins.steamId, access.actorSteamId))
          .limit(1),
        tx
          .select({ id: competitions.id })
          .from(competitions)
          .where(eq(competitions.createdBySteamId, access.actorSteamId))
          .limit(1),
      ]);

      return {
        perm: foundPerm,
        hasAssignedCups: coAdminRows.length > 0 || createdRows.length > 0,
      };
    },
  );

  if (!perm || !perm.isActive) {
    if (hasAssignedCups) {
      return {
        ok: true,
        access,
        hostPermission: null,
        canCreateCup: false,
      };
    }
    return {
      ok: false,
      status: 403,
      reason: MANAGE_ERROR_MESSAGES.host_required,
      access,
    };
  }

  return {
    ok: true,
    access,
    hostPermission: perm,
    canCreateCup: perm.allowedTypes.includes("cup"),
  };
}

export interface ManagedCompetitionSummaryRow {
  id: number;
  slug: string;
  type: string;
  title: string;
  description: string | null;
  gametype: string;
  superRegion: string;
  regions: string[];
  mappoolSlugs: string[];
  startsAt: Date;
  endsAt: Date | null;
  status: string;
  createdBySteamId: string;
  winnerSteamId: string | null;
  runnerUpSteamId: string | null;
  thirdPlaceSteamId: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
}

export type CompetitionManageAuthResult =
  | {
      ok: true;
      access: CompetitionManagerAccess;
      competition: ManagedCompetitionSummaryRow;
      isStaff: boolean;
      isCreator: boolean;
      isCoAdmin: boolean;
    }
  | {
      ok: false;
      status: 401 | 403 | 404;
      reason: string;
      access: CompetitionManagerAccess | null;
    };

export async function authorizeCompetitionManage(
  context: Pick<APIContext, "request" | "params">,
): Promise<CompetitionManageAuthResult> {
  const rawSlug = String(context.params.slug ?? "").trim().toLowerCase();
  const parsedSlug = competitionSlugSchema.safeParse(rawSlug);
  if (!parsedSlug.success) {
    return {
      ok: false,
      status: 404,
      reason: MANAGE_ERROR_MESSAGES.not_found,
      access: null,
    };
  }
  const slug = parsedSlug.data;

  const env = getWebEnv();
  const access = await resolveCompetitionManagerSession(context.request, env);
  if (!access) {
    return {
      ok: false,
      status: 401,
      reason: MANAGE_ERROR_MESSAGES.auth_required,
      access: null,
    };
  }

  if (access.mode === "player") {
    const activeBan = await getActivePlayerBan(getDb(), access.actorSteamId);
    if (activeBan) {
      return {
        ok: false,
        status: 403,
        reason: MANAGE_ERROR_MESSAGES.forbidden,
        access,
      };
    }
  }

  const lookup = await runAsCompetitionManager(access, async (tx) => {
    const compRows = await tx
      .select({
        id: competitions.id,
        slug: competitions.slug,
        type: competitions.type,
        title: competitions.title,
        description: competitions.description,
        gametype: competitions.gametype,
        superRegion: competitions.superRegion,
        regions: competitions.regions,
        mappoolSlugs: competitions.mappoolSlugs,
        startsAt: competitions.startsAt,
        endsAt: competitions.endsAt,
        status: competitions.status,
        createdBySteamId: competitions.createdBySteamId,
        winnerSteamId: competitions.winnerSteamId,
        runnerUpSteamId: competitions.runnerUpSteamId,
        thirdPlaceSteamId: competitions.thirdPlaceSteamId,
        startedAt: competitions.startedAt,
        completedAt: competitions.completedAt,
      })
      .from(competitions)
      .where(eq(competitions.slug, slug))
      .limit(1);

    const comp = compRows[0] ?? null;
    if (!comp) {
      return { comp: null, isCoAdmin: false };
    }

    if (access.mode === "staff" || comp.createdBySteamId === access.actorSteamId) {
      return { comp, isCoAdmin: false };
    }

    const adminRows = await tx
      .select({ steamId: competitionAdmins.steamId })
      .from(competitionAdmins)
      .where(
        and(
          eq(competitionAdmins.competitionId, comp.id),
          eq(competitionAdmins.steamId, access.actorSteamId),
        ),
      )
      .limit(1);

    return { comp, isCoAdmin: adminRows.length > 0 };
  });

  if (!lookup.comp) {
    return {
      ok: false,
      status: 404,
      reason: MANAGE_ERROR_MESSAGES.not_found,
      access,
    };
  }

  const isStaff = access.mode === "staff";
  const isCreator = lookup.comp.createdBySteamId === access.actorSteamId;
  const isCoAdmin = lookup.isCoAdmin;

  if (!isStaff && !isCreator && !isCoAdmin) {
    return {
      ok: false,
      status: 403,
      reason: MANAGE_ERROR_MESSAGES.forbidden,
      access,
    };
  }

  return {
    ok: true,
    access,
    competition: lookup.comp,
    isStaff,
    isCreator,
    isCoAdmin,
  };
}

export function redirectManage(
  path: string,
  params: { notice?: ManageNoticeCode; error?: ManageErrorCode; tab?: string; detail?: string },
): Response {
  const qs = new URLSearchParams();
  if (params.tab) qs.set("tab", params.tab);
  if (params.notice) qs.set("notice", params.notice);
  if (params.error) qs.set("error", params.error);
  if (params.detail) {
    const clamped = params.detail.trim().slice(0, 300);
    if (clamped) qs.set("detail", clamped);
  }
  const suffix = qs.toString();
  return redirectWithStatus(suffix ? `${path}?${suffix}` : path, {});
}

export async function canAccessHostConsole(
  request: Request,
  env: WebEnv = getWebEnv(),
  existingPlayerSession?: AuthenticatedPlayerSession | null,
): Promise<boolean> {
  const cookies = parseCookies(request.headers.get("cookie"));
  const adminCookieName = getSessionCookieName(env.publicSiteUrl);
  if (cookies[adminCookieName]) {
    const adminSession = await resolveAdminSession(getAdminDb(), request, env);
    if (adminSession && hasPermission(adminSession.role, "competitions:manage")) {
      return true;
    }
  }

  let playerSteamId: string | null = existingPlayerSession?.steamId ?? null;
  if (
    playerSteamId === null &&
    existingPlayerSession === undefined &&
    hasPlayerSessionCookie(request, env)
  ) {
    const playerSession = await resolvePlayerSession(getPlayerDb(), request, env);
    playerSteamId = playerSession?.steamId ?? null;
  }

  if (!playerSteamId) {
    return false;
  }

  const activeBan = await getActivePlayerBan(getDb(), playerSteamId);
  if (activeBan) {
    return false;
  }

  const playerDb = getPlayerDb();
  return withPlayerScope(playerDb, playerSteamId, async (tx) => {
    const [permRows, coAdminRows, createdRows] = await Promise.all([
      tx
        .select({ isActive: competitionHostPermissions.isActive })
        .from(competitionHostPermissions)
        .where(eq(competitionHostPermissions.steamId, playerSteamId))
        .limit(1),
      tx
        .select({ competitionId: competitionAdmins.competitionId })
        .from(competitionAdmins)
        .where(eq(competitionAdmins.steamId, playerSteamId))
        .limit(1),
      tx
        .select({ id: competitions.id })
        .from(competitions)
        .where(eq(competitions.createdBySteamId, playerSteamId))
        .limit(1),
    ]);
    return (
      Boolean(permRows[0]?.isActive) ||
      coAdminRows.length > 0 ||
      createdRows.length > 0
    );
  });
}
