import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type PermissionsBitField,
  type StringSelectMenuInteraction,
} from "discord.js";
import {
  adminUsers,
  competitionAdmins,
  competitionDiscordChannels,
  competitions,
  cupCeremonialDm,
  cupMatches,
  cupMatchVetoes,
  cupRegistrations,
  cupSettings,
  discordLinks,
  servers,
  type Competition,
  type Database,
} from "@warfork-ranked/db";
import {
  competitionSlugSchema,
  escapeDiscordMarkdown,
  hasPermission,
  resolveEffectiveRole,
  sanitizeEchoInput,
} from "@warfork-ranked/shared";
import {
  buildCupUrl,
  formatCompetitionRegionsLabel,
  provisionCeremonialDmAndNotify,
  provisionCupMatchAndNotify,
} from "../services/competitionCoordinator.js";
import {
  executeCupVetoReset,
  handleCupVetoButton,
  handleCupVetoSelectMenu,
} from "../services/cupVetoManager.js";
import { NO_MENTIONS } from "../services/embeds.js";
import {
  isSteamIdBanned,
  resolvePlayerContexts,
} from "../services/playerContext.js";
import type { BotRuntimeContext } from "./context.js";
import { sendDeferredInteractionReply } from "./replyHelpers.js";

const COLOR_CUP = 0x3b82f6;
const COLOR_CUP_LIVE = 0x10b981;
const ACTIVE_CUP_STATUSES = [
  "registration",
  "check_in",
  "check_in_closed",
  "ceremonial_dm",
  "in_progress",
] as const;

const STATUS_LABELS: Readonly<Record<string, string>> = {
  draft: "Draft",
  registration: "Registration Open",
  check_in: "Check-In Open",
  check_in_closed: "Check-In Closed",
  ceremonial_dm: "Ceremonial DM",
  in_progress: "In Progress",
  completed: "Completed",
  cancelled: "Cancelled",
};

const FORMAT_LABELS: Readonly<Record<string, string>> = {
  single_elim: "Single Elimination",
  double_elim: "Double Elimination",
};

export type CupActionReply = {
  ok: boolean;
  replyText: string;
};

export type CupAuthResult =
  | { ok: true; steamId: string; via: "discord_admin" | "creator" | "co_admin" | "staff" }
  | { ok: false; error: string };

function sanitizeInlineCode(value: string): string {
  return value.replaceAll("`", "").replace(/[\r\n\t]+/g, " ").trim();
}

function formatBestOfRulesShort(rules: {
  defaultBestOf: number;
  quarterFinals?: number | null;
  semiFinals?: number | null;
  thirdPlace?: number | null;
  winnersSemiFinals?: number | null;
  winnersFinal?: number | null;
  losersEarly?: number | null;
  losersSemiFinal?: number | null;
  losersFinal?: number | null;
  grandFinal?: number | null;
  grandFinalReset?: number | null;
}): string {
  const parts: string[] = [`Default Bo${rules.defaultBestOf}`];
  if (rules.quarterFinals) parts.push(`QF Bo${rules.quarterFinals}`);
  if (rules.semiFinals) parts.push(`SF Bo${rules.semiFinals}`);
  if (rules.winnersSemiFinals) parts.push(`WSF Bo${rules.winnersSemiFinals}`);
  if (rules.winnersFinal) parts.push(`WF Bo${rules.winnersFinal}`);
  if (rules.losersFinal) parts.push(`LF Bo${rules.losersFinal}`);
  if (rules.thirdPlace) parts.push(`3P Bo${rules.thirdPlace}`);
  if (rules.grandFinal) parts.push(`GF Bo${rules.grandFinal}`);
  if (rules.grandFinalReset) parts.push(`GF2 Bo${rules.grandFinalReset}`);
  return parts.join(" · ");
}

function hasDiscordManageChannelsPermission(
  memberPermissions: Readonly<PermissionsBitField> | null | undefined,
): boolean {
  if (!memberPermissions) {
    return false;
  }
  return (
    memberPermissions.has(PermissionFlagsBits.ManageChannels) ||
    memberPermissions.has(PermissionFlagsBits.ManageGuild) ||
    memberPermissions.has(PermissionFlagsBits.Administrator)
  );
}

async function getLinkedSteamId(
  db: Pick<Database, "select">,
  discordUserId: string,
): Promise<string | null> {
  const rows = await db
    .select({ steamId: discordLinks.steamId })
    .from(discordLinks)
    .where(eq(discordLinks.discordUserId, discordUserId))
    .limit(1);
  return rows[0]?.steamId ?? null;
}

async function isCompetitionCoAdmin(
  db: Pick<Database, "select">,
  competitionId: number,
  steamId: string,
): Promise<boolean> {
  const rows = await db
    .select({ steamId: competitionAdmins.steamId })
    .from(competitionAdmins)
    .where(
      and(
        eq(competitionAdmins.competitionId, competitionId),
        eq(competitionAdmins.steamId, steamId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function isLinkedCupStaff(
  db: Pick<Database, "select">,
  steamId: string,
  ownerSteamIds: ReadonlySet<string>,
): Promise<boolean> {
  const adminRows = await db
    .select({
      role: adminUsers.role,
      isActive: adminUsers.isActive,
    })
    .from(adminUsers)
    .where(eq(adminUsers.steamId, steamId))
    .limit(1);
  const role = resolveEffectiveRole(steamId, adminRows[0], ownerSteamIds);
  return role !== null && hasPermission(role, "competitions:manage");
}

async function authorizeLinkedCompetitionHost(
  db: Pick<Database, "select">,
  params: {
    discordUserId: string;
    competition: Pick<Competition, "id" | "createdBySteamId">;
    ownerSteamIds: ReadonlySet<string>;
  },
): Promise<CupAuthResult> {
  const steamId = await getLinkedSteamId(db, params.discordUserId);
  if (!steamId) {
    return {
      ok: false,
      error:
        "You must link your Warfork Ranked Steam account with `/link` first.",
    };
  }
  if (await isSteamIdBanned(db, steamId)) {
    return {
      ok: false,
      error: "Your Warfork Ranked account is currently banned.",
    };
  }
  if (params.competition.createdBySteamId === steamId) {
    return { ok: true, steamId, via: "creator" };
  }
  if (await isCompetitionCoAdmin(db, params.competition.id, steamId)) {
    return { ok: true, steamId, via: "co_admin" };
  }
  if (await isLinkedCupStaff(db, steamId, params.ownerSteamIds)) {
    return { ok: true, steamId, via: "staff" };
  }
  return {
    ok: false,
    error:
      "Only the cup creator, assigned co-admins, or linked Warfork Ranked staff can perform this action.",
  };
}

/**
 * Authorizes `/cup bind` and `/cup unbind`:
 * - `bind`: ALWAYS requires Discord `ManageChannels`/`ManageGuild`/`Administrator`
 *   in the target guild. For draft competitions, ALSO requires creator, co-admin,
 *   or linked Warfork Ranked staff (`competitions:manage`).
 * - `unbind`: allowed for Discord `ManageChannels` admins (for non-draft cups)
 *   OR the cup creator, co-admins, or linked Warfork Ranked staff.
 */
export async function authorizeCupBindUnbind(
  db: Pick<Database, "select">,
  params: {
    discordUserId: string;
    competition: Pick<Competition, "id" | "createdBySteamId" | "status">;
    memberPermissions: Readonly<PermissionsBitField> | null | undefined;
    ownerSteamIds: ReadonlySet<string>;
    action?: "bind" | "unbind";
  },
): Promise<CupAuthResult> {
  const action = params.action ?? "bind";
  const hasChannelPerm = hasDiscordManageChannelsPermission(
    params.memberPermissions,
  );

  if (action === "bind") {
    if (!hasChannelPerm) {
      return {
        ok: false,
        error:
          "You need Discord **Manage Channels** (or Administrator) permission in this server to bind a cup to a channel.",
      };
    }

    const hostAuth = await authorizeLinkedCompetitionHost(db, params);
    if (params.competition.status === "draft") {
      if (!hostAuth.ok) {
        return {
          ok: false,
          error:
            "Draft cups can only be bound by the creator, co-admins, or linked Warfork Ranked staff with Discord Manage Channels permission.",
        };
      }
      return hostAuth;
    }

    if (hostAuth.ok) {
      return hostAuth;
    }

    const linkedSteamId = await getLinkedSteamId(db, params.discordUserId);
    return {
      ok: true,
      steamId: linkedSteamId ?? "",
      via: "discord_admin",
    };
  }

  // unbind: allow either host/staff or guild ManageChannels admin (non-draft)
  const hostAuth = await authorizeLinkedCompetitionHost(db, params);
  if (hostAuth.ok) {
    return hostAuth;
  }

  if (params.competition.status !== "draft" && hasChannelPerm) {
    const linkedSteamId = await getLinkedSteamId(db, params.discordUserId);
    return {
      ok: true,
      steamId: linkedSteamId ?? "",
      via: "discord_admin",
    };
  }

  return {
    ok: false,
    error:
      params.competition.status === "draft"
        ? "Draft cups can only be unbound by the creator, co-admins, or linked Warfork Ranked staff."
        : "You must be the cup creator, a co-admin, a Discord **Manage Channels** admin, or linked Warfork Ranked staff to unbind channels.",
  };
}

/**
 * Authorizes `/cup provision`:
 * allowed strictly for the competition creator, co-admins, or linked Warfork Ranked
 * staff (`competitions:manage`). Discord channel permissions alone are NOT sufficient.
 */
export async function authorizeCupProvision(
  db: Pick<Database, "select">,
  params: {
    discordUserId: string;
    competition: Pick<Competition, "id" | "createdBySteamId">;
    ownerSteamIds: ReadonlySet<string>;
  },
): Promise<CupAuthResult> {
  return authorizeLinkedCompetitionHost(db, params);
}

/**
 * Authorizes the **Retry Server Assign** button:
 * allowed for linked match participants, cup creator, co-admins, or linked staff.
 */
export async function authorizeCupRetryServer(
  db: Pick<Database, "select">,
  params: {
    discordUserId: string;
    competition: Pick<Competition, "id" | "createdBySteamId">;
    player1SteamId: string | null;
    player2SteamId: string | null;
    ownerSteamIds: ReadonlySet<string>;
  },
): Promise<CupAuthResult> {
  const steamId = await getLinkedSteamId(db, params.discordUserId);
  if (!steamId) {
    return {
      ok: false,
      error:
        "Link your Warfork Ranked Steam account with `/link` before retrying server assignment.",
    };
  }
  if (await isSteamIdBanned(db, steamId)) {
    return {
      ok: false,
      error: "Your Warfork Ranked account is currently banned.",
    };
  }
  if (
    steamId === params.player1SteamId ||
    steamId === params.player2SteamId
  ) {
    return { ok: true, steamId, via: "creator" };
  }
  return authorizeLinkedCompetitionHost(db, params);
}

function normalizeCupSlugInput(raw: string): string | null {
  const parsed = competitionSlugSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function findCupByIdentifier(
  db: Pick<Database, "select">,
  identifier: { slug?: string; competitionId?: number },
  includeDraft: boolean,
): Promise<Competition | null> {
  const whereClause =
    identifier.competitionId !== undefined
      ? includeDraft
        ? eq(competitions.id, identifier.competitionId)
        : and(
            eq(competitions.id, identifier.competitionId),
            ne(competitions.status, "draft"),
          )
      : includeDraft
        ? eq(competitions.slug, identifier.slug!)
        : and(
            eq(competitions.slug, identifier.slug!),
            ne(competitions.status, "draft"),
          );

  const rows = await db
    .select()
    .from(competitions)
    .where(whereClause)
    .limit(1);
  const comp = rows[0];
  if (!comp || comp.type !== "cup") {
    return null;
  }
  return comp;
}

export async function executeCupJoin(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    slug?: string;
    competitionId?: number;
  },
): Promise<CupActionReply> {
  const steamId = await getLinkedSteamId(ctx.db, params.discordUserId);
  if (!steamId) {
    return {
      ok: false,
      replyText: [
        "Link your Warfork Ranked Steam account before joining a cup:",
        `1. Sign in at ${ctx.env.publicSiteUrl}/profile`,
        "2. Copy your verification code (`WFR-XXXX-XXXX`)",
        "3. Run `/link code:<WFR-XXXX-XXXX>`",
      ].join("\n"),
    };
  }

  if (await isSteamIdBanned(ctx.db, steamId)) {
    return {
      ok: false,
      replyText:
        "Your Warfork Ranked account is currently banned and cannot register for cups.",
    };
  }

  const outcome = await ctx.db.transaction(async (tx) => {
    const comp = await findCupByIdentifier(
      tx,
      { slug: params.slug, competitionId: params.competitionId },
      false,
    );
    if (!comp) {
      return { kind: "not_found" as const };
    }

    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_reg:${comp.id}`}))`,
    );

    const freshCompRows = await tx
      .select({ status: competitions.status })
      .from(competitions)
      .where(eq(competitions.id, comp.id))
      .limit(1);
    const freshStatus = freshCompRows[0]?.status;
    if (!freshStatus) {
      return { kind: "not_found" as const };
    }
    const lockedComp = { ...comp, status: freshStatus };

    const settingsRows = await tx
      .select({
        maxPlayers: cupSettings.maxPlayers,
        bracketGeneratedAt: cupSettings.bracketGeneratedAt,
      })
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, comp.id))
      .limit(1);
    const settings = settingsRows[0];
    if (!settings) {
      return { kind: "not_found" as const };
    }

    if (settings.bracketGeneratedAt !== null) {
      return { kind: "bracket_locked" as const, comp: lockedComp };
    }
    if (
      lockedComp.status !== "registration" &&
      lockedComp.status !== "check_in"
    ) {
      return { kind: "closed" as const, comp: lockedComp };
    }

    const existingRows = await tx
      .select({
        id: cupRegistrations.id,
        status: cupRegistrations.status,
      })
      .from(cupRegistrations)
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          eq(cupRegistrations.steamId, steamId),
        ),
      )
      .limit(1);
    const existing = existingRows[0] ?? null;

    if (existing) {
      if (existing.status === "disqualified") {
        return { kind: "disqualified" as const, comp };
      }
      if (
        existing.status === "registered" ||
        existing.status === "waitlisted" ||
        existing.status === "checked_in"
      ) {
        return {
          kind: "already_registered" as const,
          comp,
          status: existing.status,
        };
      }
    }

    const mainCountRows = await tx
      .select({ total: count() })
      .from(cupRegistrations)
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          eq(cupRegistrations.wasWaitlisted, false),
          inArray(cupRegistrations.status, ["registered", "checked_in"]),
        ),
      );
    const mainCount = Number(mainCountRows[0]?.total ?? 0);
    const isWaitlisted = mainCount >= settings.maxPlayers;
    const targetStatus = isWaitlisted ? "waitlisted" : "registered";
    const now = new Date();

    if (existing) {
      await tx
        .update(cupRegistrations)
        .set({
          status: targetStatus,
          wasWaitlisted: isWaitlisted,
          seed: null,
          seedOrdinalSnapshot: null,
          seedRatingSnapshot: null,
          seedRegionSnapshot: null,
          registeredAt: now,
          checkedInAt: null,
          updatedAt: now,
        })
        .where(eq(cupRegistrations.id, existing.id));
    } else {
      await tx.insert(cupRegistrations).values({
        competitionId: comp.id,
        steamId,
        status: targetStatus,
        wasWaitlisted: isWaitlisted,
        registeredAt: now,
        updatedAt: now,
      });
    }

    return {
      kind: isWaitlisted ? ("waitlisted" as const) : ("registered" as const),
      comp,
    };
  });

  switch (outcome.kind) {
    case "not_found":
      return { ok: false, replyText: "Cup not found." };
    case "bracket_locked":
      return {
        ok: false,
        replyText: `Registration is locked because the bracket for **${escapeDiscordMarkdown(outcome.comp.title)}** has already been generated.`,
      };
    case "closed":
      return {
        ok: false,
        replyText: `Registration is not currently open for **${escapeDiscordMarkdown(outcome.comp.title)}** (${STATUS_LABELS[outcome.comp.status] ?? outcome.comp.status}).`,
      };
    case "disqualified":
      return {
        ok: false,
        replyText: `You have been disqualified from **${escapeDiscordMarkdown(outcome.comp.title)}** and cannot re-register.`,
      };
    case "already_registered":
      return {
        ok: true,
        replyText: `You are already signed up for **${escapeDiscordMarkdown(outcome.comp.title)}** (status: **${outcome.status.replaceAll("_", " ")}**).`,
      };
    case "waitlisted":
      return {
        ok: true,
        replyText: `⏳ Main bracket is full — you joined the **waitlist** for **${escapeDiscordMarkdown(outcome.comp.title)}**! Remember to run \`/cup checkin ${sanitizeInlineCode(outcome.comp.slug)}\` when check-in opens for priority promotion.`,
      };
    case "registered":
      return {
        ok: true,
        replyText: `✅ Registered for **${escapeDiscordMarkdown(outcome.comp.title)}**! Don't forget to check in with \`/cup checkin ${sanitizeInlineCode(outcome.comp.slug)}\` once check-in opens.`,
      };
  }
}

export async function executeCupLeave(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    slug?: string;
    competitionId?: number;
  },
): Promise<CupActionReply> {
  const steamId = await getLinkedSteamId(ctx.db, params.discordUserId);
  if (!steamId) {
    return {
      ok: false,
      replyText:
        "Link your Warfork Ranked Steam account with `/link` before withdrawing from a cup.",
    };
  }

  const outcome = await ctx.db.transaction(async (tx) => {
    const comp = await findCupByIdentifier(
      tx,
      { slug: params.slug, competitionId: params.competitionId },
      false,
    );
    if (!comp) {
      return { kind: "not_found" as const };
    }

    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_reg:${comp.id}`}))`,
    );

    const freshCompRows = await tx
      .select({ status: competitions.status })
      .from(competitions)
      .where(eq(competitions.id, comp.id))
      .limit(1);
    const freshStatus = freshCompRows[0]?.status;
    if (!freshStatus) {
      return { kind: "not_found" as const };
    }
    const lockedComp = { ...comp, status: freshStatus };

    const settingsRows = await tx
      .select({ bracketGeneratedAt: cupSettings.bracketGeneratedAt })
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, comp.id))
      .limit(1);
    const settings = settingsRows[0];
    if (!settings) {
      return { kind: "not_found" as const };
    }

    if (settings.bracketGeneratedAt !== null) {
      return { kind: "bracket_locked" as const, comp: lockedComp };
    }
    if (
      lockedComp.status !== "registration" &&
      lockedComp.status !== "check_in" &&
      lockedComp.status !== "check_in_closed"
    ) {
      return { kind: "closed" as const, comp: lockedComp };
    }

    const existingRows = await tx
      .select({
        id: cupRegistrations.id,
        status: cupRegistrations.status,
      })
      .from(cupRegistrations)
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          eq(cupRegistrations.steamId, steamId),
        ),
      )
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { kind: "not_registered" as const, comp };
    }
    if (existing.status === "disqualified") {
      return { kind: "disqualified" as const, comp };
    }
    if (
      existing.status !== "registered" &&
      existing.status !== "waitlisted" &&
      existing.status !== "checked_in"
    ) {
      return { kind: "not_registered" as const, comp };
    }

    await tx
      .update(cupRegistrations)
      .set({
        status: "withdrawn",
        seed: null,
        checkedInAt: null,
        updatedAt: new Date(),
      })
      .where(eq(cupRegistrations.id, existing.id));

    return { kind: "withdrawn" as const, comp };
  });

  switch (outcome.kind) {
    case "not_found":
      return { ok: false, replyText: "Cup not found." };
    case "bracket_locked":
      return {
        ok: false,
        replyText: `Cannot withdraw after the bracket for **${escapeDiscordMarkdown(outcome.comp.title)}** has been generated. Contact a cup host if you need to forfeit.`,
      };
    case "closed":
      return {
        ok: false,
        replyText: `Withdrawals are closed for **${escapeDiscordMarkdown(outcome.comp.title)}**.`,
      };
    case "disqualified":
      return {
        ok: false,
        replyText: `You have been disqualified from **${escapeDiscordMarkdown(outcome.comp.title)}**.`,
      };
    case "not_registered":
      return {
        ok: false,
        replyText: `You are not currently registered for **${escapeDiscordMarkdown(outcome.comp.title)}**.`,
      };
    case "withdrawn":
      return {
        ok: true,
        replyText: `👋 Withdrawn from **${escapeDiscordMarkdown(outcome.comp.title)}**.`,
      };
  }
}

export async function executeCupCheckIn(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    slug?: string;
    competitionId?: number;
  },
): Promise<CupActionReply> {
  const steamId = await getLinkedSteamId(ctx.db, params.discordUserId);
  if (!steamId) {
    return {
      ok: false,
      replyText: [
        "Link your Warfork Ranked Steam account before checking in:",
        `1. Sign in at ${ctx.env.publicSiteUrl}/profile`,
        "2. Copy your verification code (`WFR-XXXX-XXXX`)",
        "3. Run `/link code:<WFR-XXXX-XXXX>`",
      ].join("\n"),
    };
  }

  if (await isSteamIdBanned(ctx.db, steamId)) {
    return {
      ok: false,
      replyText:
        "Your Warfork Ranked account is currently banned and cannot check in for cups.",
    };
  }

  const outcome = await ctx.db.transaction(async (tx) => {
    const comp = await findCupByIdentifier(
      tx,
      { slug: params.slug, competitionId: params.competitionId },
      false,
    );
    if (!comp) {
      return { kind: "not_found" as const };
    }

    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_reg:${comp.id}`}))`,
    );

    const freshCompRows = await tx
      .select({ status: competitions.status })
      .from(competitions)
      .where(eq(competitions.id, comp.id))
      .limit(1);
    const freshStatus = freshCompRows[0]?.status;
    if (!freshStatus) {
      return { kind: "not_found" as const };
    }
    const lockedComp = { ...comp, status: freshStatus };

    const settingsRows = await tx
      .select({
        checkInOpensAt: cupSettings.checkInOpensAt,
        checkInClosesAt: cupSettings.checkInClosesAt,
        bracketGeneratedAt: cupSettings.bracketGeneratedAt,
      })
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, comp.id))
      .limit(1);
    const settings = settingsRows[0];
    if (!settings) {
      return { kind: "not_found" as const };
    }

    if (settings.bracketGeneratedAt !== null) {
      return { kind: "bracket_locked" as const, comp: lockedComp };
    }
    if (lockedComp.status !== "check_in") {
      return { kind: "window_closed" as const, comp: lockedComp, settings };
    }

    const existingRows = await tx
      .select({
        id: cupRegistrations.id,
        status: cupRegistrations.status,
        wasWaitlisted: cupRegistrations.wasWaitlisted,
      })
      .from(cupRegistrations)
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          eq(cupRegistrations.steamId, steamId),
        ),
      )
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { kind: "not_registered" as const, comp };
    }
    if (existing.status === "disqualified") {
      return { kind: "disqualified" as const, comp };
    }
    if (existing.status === "checked_in") {
      return { kind: "already_checked_in" as const, comp };
    }
    if (
      existing.status !== "registered" &&
      existing.status !== "waitlisted"
    ) {
      return { kind: "not_registered" as const, comp };
    }

    const now = new Date();
    await tx
      .update(cupRegistrations)
      .set({
        status: "checked_in",
        checkedInAt: now,
        updatedAt: now,
      })
      .where(eq(cupRegistrations.id, existing.id));

    return {
      kind: "checked_in" as const,
      comp,
      wasWaitlisted: existing.wasWaitlisted,
    };
  });

  switch (outcome.kind) {
    case "not_found":
      return { ok: false, replyText: "Cup not found." };
    case "bracket_locked":
      return {
        ok: false,
        replyText: `Check-in is closed because the bracket for **${escapeDiscordMarkdown(outcome.comp.title)}** has already been generated.`,
      };
    case "window_closed": {
      const opensUnix = Math.floor(
        outcome.settings.checkInOpensAt.getTime() / 1000,
      );
      const closesUnix = Math.floor(
        outcome.settings.checkInClosesAt.getTime() / 1000,
      );
      return {
        ok: false,
        replyText: `Check-in is not currently open for **${escapeDiscordMarkdown(outcome.comp.title)}** (${STATUS_LABELS[outcome.comp.status] ?? outcome.comp.status}). Scheduled window: <t:${opensUnix}:F> – <t:${closesUnix}:F>.`,
      };
    }
    case "not_registered":
      return {
        ok: false,
        replyText: `You are not registered for **${escapeDiscordMarkdown(outcome.comp.title)}**. Use \`/cup join ${sanitizeInlineCode(outcome.comp.slug)}\` first.`,
      };
    case "disqualified":
      return {
        ok: false,
        replyText: `You have been disqualified from **${escapeDiscordMarkdown(outcome.comp.title)}**.`,
      };
    case "already_checked_in":
      return {
        ok: true,
        replyText: `✅ You are already checked in for **${escapeDiscordMarkdown(outcome.comp.title)}**!`,
      };
    case "checked_in":
      return {
        ok: true,
        replyText: outcome.wasWaitlisted
          ? `✅ Checked in on the **waitlist** for **${escapeDiscordMarkdown(outcome.comp.title)}**! You will be promoted in signup order if main-spot players do not check in.`
          : `✅ Checked in for **${escapeDiscordMarkdown(outcome.comp.title)}**! Good luck & have fun.`,
      };
  }
}

export async function executeCupBind(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    guildId: string | null;
    channelId: string;
    slug: string;
    memberPermissions: Readonly<PermissionsBitField> | null | undefined;
  },
): Promise<CupActionReply> {
  if (!params.guildId) {
    return {
      ok: false,
      replyText: "`/cup bind` can only be used inside a Discord server channel.",
    };
  }

  const comp = await findCupByIdentifier(ctx.db, { slug: params.slug }, true);
  if (!comp) {
    return { ok: false, replyText: "Cup not found." };
  }

  const auth = await authorizeCupBindUnbind(ctx.db, {
    discordUserId: params.discordUserId,
    competition: comp,
    memberPermissions: params.memberPermissions,
    ownerSteamIds: ctx.env.adminOwnerSteamIds,
    action: "bind",
  });
  if (!auth.ok) {
    return {
      ok: false,
      replyText:
        comp.status === "draft" ? "Cup not found." : auth.error,
    };
  }

  await ctx.db
    .insert(competitionDiscordChannels)
    .values({
      competitionId: comp.id,
      channelId: params.channelId,
      discordServerId: params.guildId,
      boundByDiscordId: params.discordUserId,
      boundBySteamId: auth.steamId,
      createdAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        competitionDiscordChannels.competitionId,
        competitionDiscordChannels.channelId,
      ],
      set: {
        discordServerId: params.guildId,
        boundByDiscordId: params.discordUserId,
        boundBySteamId: auth.steamId,
      },
    });

  return {
    ok: true,
    replyText: `✅ Bound this channel to **${escapeDiscordMarkdown(comp.title)}** (\`${sanitizeInlineCode(comp.slug)}\`). Check-in reminders, match-ready pings, results, and the final podium will be posted here.`,
  };
}

export async function executeCupUnbind(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    guildId: string | null;
    channelId: string;
    slug: string;
    memberPermissions: Readonly<PermissionsBitField> | null | undefined;
  },
): Promise<CupActionReply> {
  if (!params.guildId) {
    return {
      ok: false,
      replyText: "`/cup unbind` can only be used inside a Discord server channel.",
    };
  }

  const comp = await findCupByIdentifier(ctx.db, { slug: params.slug }, true);
  if (!comp) {
    return { ok: false, replyText: "Cup not found." };
  }

  const auth = await authorizeCupBindUnbind(ctx.db, {
    discordUserId: params.discordUserId,
    competition: comp,
    memberPermissions: params.memberPermissions,
    ownerSteamIds: ctx.env.adminOwnerSteamIds,
    action: "unbind",
  });
  if (!auth.ok) {
    return {
      ok: false,
      replyText:
        comp.status === "draft" ? "Cup not found." : auth.error,
    };
  }

  const deleted = await ctx.db
    .delete(competitionDiscordChannels)
    .where(
      and(
        eq(competitionDiscordChannels.competitionId, comp.id),
        eq(competitionDiscordChannels.channelId, params.channelId),
      ),
    )
    .returning({ channelId: competitionDiscordChannels.channelId });

  if (deleted.length === 0) {
    return {
      ok: true,
      replyText: `This channel was not bound to **${escapeDiscordMarkdown(comp.title)}**.`,
    };
  }

  return {
    ok: true,
    replyText: `✅ Unbound this channel from **${escapeDiscordMarkdown(comp.title)}** (\`${sanitizeInlineCode(comp.slug)}\`).`,
  };
}

export async function executeCupProvision(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    slug: string;
    matchKey: string;
  },
): Promise<CupActionReply> {
  const comp = await findCupByIdentifier(ctx.db, { slug: params.slug }, false);
  if (!comp) {
    return { ok: false, replyText: "Cup not found." };
  }

  const auth = await authorizeCupProvision(ctx.db, {
    discordUserId: params.discordUserId,
    competition: comp,
    ownerSteamIds: ctx.env.adminOwnerSteamIds,
  });
  if (!auth.ok) {
    return { ok: false, replyText: auth.error };
  }

  const normalizedKey = params.matchKey.trim().toUpperCase();
  const matchRows = await ctx.db
    .select()
    .from(cupMatches)
    .where(
      and(
        eq(cupMatches.competitionId, comp.id),
        sql`UPPER(${cupMatches.matchKey}) = ${normalizedKey}`,
      ),
    )
    .limit(1);
  const match = matchRows[0];
  if (!match) {
    return {
      ok: false,
      replyText: `Match \`${sanitizeEchoInput(params.matchKey, 16)}\` was not found in **${escapeDiscordMarkdown(comp.title)}**.`,
    };
  }

  if (match.status !== "ready" && match.status !== "in_progress") {
    return {
      ok: false,
      replyText: `Match \`${sanitizeInlineCode(match.matchKey)}\` is currently **${match.status}** and cannot be provisioned.`,
    };
  }

  if (match.serverId !== null) {
    const srvRows = await ctx.db
      .select({
        name: servers.name,
        host: servers.host,
        udpPort: servers.udpPort,
      })
      .from(servers)
      .where(eq(servers.id, match.serverId))
      .limit(1);
    const srv = srvRows[0];
    if (srv) {
      const addr = `${srv.host}:${srv.udpPort}`;
      return {
        ok: true,
        replyText: `Match \`${sanitizeInlineCode(match.matchKey)}\` already has **${escapeDiscordMarkdown(srv.name)}** assigned (\`/connect ${sanitizeInlineCode(addr)}\` · steam://connect/${sanitizeInlineCode(addr)}).`,
      };
    }
  }

  const res = ctx.competitionCoordinator?.provisionMatchAndNotify
    ? await ctx.competitionCoordinator.provisionMatchAndNotify(comp.id, match.id)
    : await provisionCupMatchAndNotify(
        {
          db: ctx.db,
          discordClient: ctx.client,
          workerClient: ctx.workerClient,
          env: ctx.env,
          logger: ctx.logger,
        },
        comp.id,
        match.id,
      );

  if (res.alreadyInProgress) {
    return {
      ok: false,
      replyText: `⏳ Server provisioning is already in progress for \`${sanitizeInlineCode(match.matchKey)}\`. Please wait a moment.`,
    };
  }

  if (res.alreadyAssigned && res.server) {
    return {
      ok: true,
      replyText: `Match \`${sanitizeInlineCode(match.matchKey)}\` already has **${escapeDiscordMarkdown(res.server.name)}** assigned (\`/connect ${sanitizeInlineCode(res.server.connectAddress)}\`).`,
    };
  }

  if (!res.server) {
    return {
      ok: false,
      replyText: `⚠️ Could not assign a server for \`${sanitizeInlineCode(match.matchKey)}\`: ${escapeDiscordMarkdown(res.warning ?? "All servers in this cup's regions are busy or offline.")}`,
    };
  }

  const warningSuffix = res.warning
    ? ` ⚠️ ${escapeDiscordMarkdown(res.warning)}`
    : "";
  return {
    ok: true,
    replyText: `✅ Assigned **${escapeDiscordMarkdown(res.server.name)}** to \`${sanitizeInlineCode(match.matchKey)}\` — \`/connect ${sanitizeInlineCode(res.server.connectAddress)}\` (steam://connect/${sanitizeInlineCode(res.server.connectAddress)}).${warningSuffix}`,
  };
}

export async function handleCupListCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply();

  const rows = await ctx.db
    .select({
      id: competitions.id,
      slug: competitions.slug,
      title: competitions.title,
      superRegion: competitions.superRegion,
      regions: competitions.regions,
      startsAt: competitions.startsAt,
      status: competitions.status,
      format: cupSettings.format,
      maxPlayers: cupSettings.maxPlayers,
    })
    .from(competitions)
    .innerJoin(cupSettings, eq(cupSettings.competitionId, competitions.id))
    .where(
      and(
        eq(competitions.type, "cup"),
        inArray(competitions.status, [...ACTIVE_CUP_STATUSES]),
      ),
    )
    .orderBy(asc(competitions.startsAt))
    .limit(15);

  if (rows.length === 0) {
    await sendDeferredInteractionReply(interaction, {
      content: `No upcoming or live Duel Cups right now. Browse past cups at ${ctx.env.publicSiteUrl.replace(/\/+$/, "")}/competitions`,
      ephemeral: false,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const compIds = rows.map((r) => r.id);
  const regRows = await ctx.db
    .select({
      competitionId: cupRegistrations.competitionId,
      status: cupRegistrations.status,
      wasWaitlisted: cupRegistrations.wasWaitlisted,
    })
    .from(cupRegistrations)
    .where(inArray(cupRegistrations.competitionId, compIds));

  const countsMap = new Map<
    number,
    { main: number; waitlist: number; checkedIn: number }
  >();
  for (const r of regRows) {
    const entry = countsMap.get(r.competitionId) ?? {
      main: 0,
      waitlist: 0,
      checkedIn: 0,
    };
    if (
      !r.wasWaitlisted &&
      (r.status === "registered" || r.status === "checked_in")
    ) {
      entry.main += 1;
    } else if (r.wasWaitlisted && r.status === "waitlisted") {
      entry.waitlist += 1;
    }
    if (r.status === "checked_in") {
      entry.checkedIn += 1;
    }
    countsMap.set(r.competitionId, entry);
  }

  const lines = rows.map((r) => {
    const counts = countsMap.get(r.id) ?? {
      main: 0,
      waitlist: 0,
      checkedIn: 0,
    };
    const startsUnix = Math.floor(r.startsAt.getTime() / 1000);
    const url = buildCupUrl(ctx.env.publicSiteUrl, r.slug);
    const statusLabel = STATUS_LABELS[r.status] ?? r.status;
    const formatLabel = FORMAT_LABELS[r.format] ?? r.format;
    const regionsLabel = escapeDiscordMarkdown(
      formatCompetitionRegionsLabel(r.superRegion, r.regions),
    );
    const playerText = `${counts.main}/${r.maxPlayers}${counts.waitlist > 0 ? ` (+${counts.waitlist} WL)` : ""}${
      r.status === "check_in" || r.status === "in_progress"
        ? ` · ${counts.checkedIn} checked in`
        : ""
    }`;

    return [
      `• **[${escapeDiscordMarkdown(r.title)}](${url})** (\`${sanitizeInlineCode(r.slug)}\`) — **${statusLabel}**`,
      `  ${formatLabel} · ${regionsLabel} · ${playerText} · <t:${startsUnix}:F>`,
    ].join("\n");
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR_CUP)
    .setTitle("Warfork Ranked — Active & Upcoming Duel Cups")
    .setDescription(lines.join("\n\n").slice(0, 4096))
    .setFooter({
      text: "Use /cup info <slug> or /cup join <slug> to register",
    })
    .setTimestamp();

  await interaction.editReply({
    embeds: [embed],
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleCupInfoCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const rawSlug = interaction.options.getString("cup", true);
  const slug = normalizeCupSlugInput(rawSlug);
  if (!slug) {
    await interaction.reply({
      content: `Invalid cup slug "${sanitizeEchoInput(rawSlug, 48)}".`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.deferReply();

  const comp = await findCupByIdentifier(ctx.db, { slug }, false);
  if (!comp) {
    await sendDeferredInteractionReply(interaction, {
      content: `Cup \`${sanitizeEchoInput(slug, 48)}\` was not found.`,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const [settingsRows, regRows] = await Promise.all([
    ctx.db
      .select()
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, comp.id))
      .limit(1),
    ctx.db
      .select({
        status: cupRegistrations.status,
        wasWaitlisted: cupRegistrations.wasWaitlisted,
      })
      .from(cupRegistrations)
      .where(eq(cupRegistrations.competitionId, comp.id)),
  ]);
  const settings = settingsRows[0];
  if (!settings) {
    await sendDeferredInteractionReply(interaction, {
      content: `Cup \`${sanitizeEchoInput(slug, 48)}\` settings were not found.`,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const mainCount = regRows.filter(
    (r) =>
      !r.wasWaitlisted &&
      (r.status === "registered" || r.status === "checked_in"),
  ).length;
  const waitlistCount = regRows.filter(
    (r) => r.wasWaitlisted && r.status === "waitlisted",
  ).length;
  const checkedInCount = regRows.filter(
    (r) => r.status === "checked_in",
  ).length;

  const cupUrl = buildCupUrl(ctx.env.publicSiteUrl, comp.slug);
  const startsUnix = Math.floor(comp.startsAt.getTime() / 1000);
  const opensUnix = Math.floor(settings.checkInOpensAt.getTime() / 1000);
  const closesUnix = Math.floor(settings.checkInClosesAt.getTime() / 1000);
  const safeTitle = escapeDiscordMarkdown(comp.title);
  const safeDesc = comp.description
    ? escapeDiscordMarkdown(comp.description).slice(0, 600)
    : null;

  const embed = new EmbedBuilder()
    .setColor(comp.status === "in_progress" ? COLOR_CUP_LIVE : COLOR_CUP)
    .setTitle(safeTitle.slice(0, 256))
    .setURL(cupUrl)
    .setDescription(
      [
        ...(safeDesc ? [safeDesc, ""] : []),
        `• **Status:** ${STATUS_LABELS[comp.status] ?? comp.status}`,
        `• **Format:** ${FORMAT_LABELS[settings.format] ?? settings.format}${
          settings.format === "double_elim"
            ? settings.grandFinalMode === "upper_advantage"
              ? " (1–0 UB Adv)"
              : " (GF Reset)"
            : settings.format === "single_elim" && settings.hasThirdPlaceMatch
              ? " (3rd Place)"
              : ""
        }`,
        `• **Region:** ${escapeDiscordMarkdown(formatCompetitionRegionsLabel(comp.superRegion, comp.regions))}`,
        `• **Starts:** <t:${startsUnix}:F> (<t:${startsUnix}:R>)`,
        `• **Check-In:** <t:${opensUnix}:t> – <t:${closesUnix}:t>`,
        `• **Players:** ${mainCount}/${settings.maxPlayers}${waitlistCount > 0 ? ` (+${waitlistCount} waitlisted)` : ""} · ${checkedInCount} checked in (min ${settings.minPlayers})`,
        `• **Series:** ${formatBestOfRulesShort(settings.bestOfRulesJson)}`,
        ...(settings.vetoMode !== "none"
          ? [
              `• **Map Veto:** ${settings.vetoMode === "ban_first" ? "Ban-First" : "Pick-First"} (${
                settings.vetoVenue === "discord_only"
                  ? "Discord Only"
                  : settings.vetoVenue === "ingame_only"
                    ? "In-Game Only"
                    : "Discord or In-Game"
              })`,
            ]
          : []),
        ...(settings.ceremonialDmEnabled
          ? [
              `• **Ceremonial DM:** ${settings.ceremonialDmMap ? `\`${sanitizeInlineCode(settings.ceremonialDmMap)}\`` : "Enabled"} (${settings.ceremonialDmTimeLimitMin}m${settings.ceremonialDmMinPlayersGt != null ? ` · if > ${settings.ceremonialDmMinPlayersGt} players check in` : ""}${settings.ceremonialDmDeterminesSeeding ? " · Determines Seeding" : ""})`,
            ]
          : []),
      ]
        .join("\n")
        .slice(0, 4096),
    )
    .addFields({
      name: `Mappool (${comp.mappoolSlugs.length})`,
      value: [...comp.mappoolSlugs]
        .sort((a, b) => a.localeCompare(b))
        .map((m) => `\`${sanitizeInlineCode(m)}\``)
        .join(", ")
        .slice(0, 1024),
      inline: false,
    })
    .setFooter({ text: `Slug: ${comp.slug} · Warfork Ranked` })
    .setTimestamp();

  const canRegisterOrWithdraw =
    settings.bracketGeneratedAt === null &&
    (comp.status === "registration" || comp.status === "check_in");
  const canCheckIn =
    settings.bracketGeneratedAt === null && comp.status === "check_in";

  const buttons: ButtonBuilder[] = [];
  if (settings.bracketGeneratedAt === null && comp.status !== "completed" && comp.status !== "cancelled") {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`wfr:cup:join:${comp.id}`)
        .setLabel("Register")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!canRegisterOrWithdraw),
      new ButtonBuilder()
        .setCustomId(`wfr:cup:leave:${comp.id}`)
        .setLabel("Withdraw")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(
          !canRegisterOrWithdraw && comp.status !== "check_in_closed",
        ),
      new ButtonBuilder()
        .setCustomId(`wfr:cup:checkin:${comp.id}`)
        .setLabel("Check In")
        .setStyle(ButtonStyle.Success)
        .setDisabled(!canCheckIn),
    );
  }
  buttons.push(
    new ButtonBuilder()
      .setLabel("Open Cup Page")
      .setStyle(ButtonStyle.Link)
      .setURL(cupUrl),
  );

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);

  await interaction.editReply({
    embeds: [embed],
    components: [row],
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleCupBracketCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const rawSlug = interaction.options.getString("cup", true);
  const slug = normalizeCupSlugInput(rawSlug);
  if (!slug) {
    await interaction.reply({
      content: `Invalid cup slug "${sanitizeEchoInput(rawSlug, 48)}".`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.deferReply();

  const comp = await findCupByIdentifier(ctx.db, { slug }, false);
  if (!comp) {
    await sendDeferredInteractionReply(interaction, {
      content: `Cup \`${sanitizeEchoInput(slug, 48)}\` was not found.`,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const cupUrl = buildCupUrl(ctx.env.publicSiteUrl, comp.slug);
  const matchRows = await ctx.db
    .select()
    .from(cupMatches)
    .where(
      and(
        eq(cupMatches.competitionId, comp.id),
        ne(cupMatches.status, "bye"),
      ),
    )
    .orderBy(asc(cupMatches.roundNumber), asc(cupMatches.matchOrder));

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel("View Full Bracket")
      .setStyle(ButtonStyle.Link)
      .setURL(cupUrl),
  );

  if (matchRows.length === 0) {
    const embed = new EmbedBuilder()
      .setColor(COLOR_CUP)
      .setTitle(`${escapeDiscordMarkdown(comp.title)} — Bracket`.slice(0, 256))
      .setURL(cupUrl)
      .setDescription("The bracket has not been generated yet.")
      .setFooter({ text: `Status: ${STATUS_LABELS[comp.status] ?? comp.status}` })
      .setTimestamp();
    await interaction.editReply({
      embeds: [embed],
      components: [row],
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const steamIds = Array.from(
    new Set(
      [
        comp.winnerSteamId,
        comp.runnerUpSteamId,
        comp.thirdPlaceSteamId,
        ...matchRows.flatMap((m) => [m.player1SteamId, m.player2SteamId]),
      ].filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );

  const playerContexts = await resolvePlayerContexts(ctx.db, steamIds, {
    region: comp.regions[0],
  });
  const nameOf = (steamId: string | null) =>
    steamId
      ? (playerContexts.get(steamId)?.escapedDisplayName ?? "Player")
      : "TBD";

  const activeMatches = matchRows.filter(
    (m) => m.status === "ready" || m.status === "in_progress",
  );
  const completedMatches = matchRows
    .filter((m) => m.status === "completed")
    .slice(-6)
    .reverse();

  const embed = new EmbedBuilder()
    .setColor(comp.status === "in_progress" ? COLOR_CUP_LIVE : COLOR_CUP)
    .setTitle(
      `${escapeDiscordMarkdown(comp.title)} — Bracket (${STATUS_LABELS[comp.status] ?? comp.status})`.slice(
        0,
        256,
      ),
    )
    .setURL(cupUrl)
    .setTimestamp();

  if (comp.status === "completed" && comp.winnerSteamId) {
    const podium = [`🥇 **Champion:** ${nameOf(comp.winnerSteamId)}`];
    if (comp.runnerUpSteamId) {
      podium.push(`🥈 **Runner-Up:** ${nameOf(comp.runnerUpSteamId)}`);
    }
    if (comp.thirdPlaceSteamId) {
      podium.push(`🥉 **3rd Place:** ${nameOf(comp.thirdPlaceSteamId)}`);
    }
    embed.setDescription(podium.join("\n"));
  }

  if (activeMatches.length > 0) {
    const activeLines = activeMatches.slice(0, 12).map((m) => {
      const score = `${m.player1Wins}–${m.player2Wins}`;
      const statusBadge = m.status === "in_progress" ? "🟢 Live" : "⏳ Ready";
      const advTag = m.player1MapAdvantage === 1 ? ", 1–0 UB Adv" : "";
      return `• \`${sanitizeInlineCode(m.matchKey)}\` **${escapeDiscordMarkdown(m.stageLabel)}** (Bo${m.bestOf}${advTag}, ${statusBadge}): **${nameOf(m.player1SteamId)}** ${score} **${nameOf(m.player2SteamId)}**`;
    });
    embed.addFields({
      name: `Current Matchups (${activeMatches.length})`,
      value: activeLines.join("\n").slice(0, 1024),
      inline: false,
    });
  } else if (comp.status !== "completed") {
    embed.addFields({
      name: "Current Matchups",
      value: "_No matches are currently ready or in progress._",
      inline: false,
    });
  }

  if (completedMatches.length > 0) {
    const doneLines = completedMatches.map((m) => {
      const wo = m.isWalkover ? " (WO)" : "";
      const advTag = m.player1MapAdvantage === 1 ? " [1–0 UB Adv]" : "";
      return `• \`${sanitizeInlineCode(m.matchKey)}\` **${escapeDiscordMarkdown(m.stageLabel)}**: **${nameOf(m.player1SteamId)}** ${m.player1Wins}–${m.player2Wins} **${nameOf(m.player2SteamId)}**${advTag}${wo}`;
    });
    embed.addFields({
      name: "Recent Results",
      value: doneLines.join("\n").slice(0, 1024),
      inline: false,
    });
  }

  await interaction.editReply({
    embeds: [embed],
    components: [row],
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleCupCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const sub = interaction.options.getSubcommand(true);

  if (sub === "list") {
    await handleCupListCommand(interaction, ctx);
    return;
  }
  if (sub === "info") {
    await handleCupInfoCommand(interaction, ctx);
    return;
  }
  if (sub === "bracket") {
    await handleCupBracketCommand(interaction, ctx);
    return;
  }

  const rawSlug = interaction.options.getString("cup", true);
  const slug = normalizeCupSlugInput(rawSlug);
  if (!slug) {
    await interaction.reply({
      content: `Invalid cup slug "${sanitizeEchoInput(rawSlug, 48)}".`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let res: CupActionReply;
  switch (sub) {
    case "join":
      res = await executeCupJoin(ctx, {
        discordUserId: interaction.user.id,
        slug,
      });
      break;
    case "leave":
      res = await executeCupLeave(ctx, {
        discordUserId: interaction.user.id,
        slug,
      });
      break;
    case "checkin":
      res = await executeCupCheckIn(ctx, {
        discordUserId: interaction.user.id,
        slug,
      });
      break;
    case "bind":
      res = await executeCupBind(ctx, {
        discordUserId: interaction.user.id,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        slug,
        memberPermissions: interaction.memberPermissions,
      });
      break;
    case "unbind":
      res = await executeCupUnbind(ctx, {
        discordUserId: interaction.user.id,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        slug,
        memberPermissions: interaction.memberPermissions,
      });
      break;
    case "provision": {
      const matchKey = interaction.options.getString("match_key", true);
      res = await executeCupProvision(ctx, {
        discordUserId: interaction.user.id,
        slug,
        matchKey,
      });
      break;
    }
    case "veto-reset": {
      const matchKey = interaction.options.getString("match_key", true);
      res = await executeCupVetoReset(ctx, {
        discordUserId: interaction.user.id,
        slug,
        matchKey,
      });
      break;
    }
    default:
      res = { ok: false, replyText: "Unknown `/cup` subcommand." };
  }

  await interaction.editReply({
    content: res.replyText,
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleCupSelectMenuInteraction(
  interaction: StringSelectMenuInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await handleCupVetoSelectMenu(interaction, ctx);
}

export async function handleCupButtonInteraction(
  interaction: ButtonInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  if (await handleCupVetoButton(interaction, ctx)) {
    return;
  }

  if (interaction.customId.startsWith("cup_provision_ingame:")) {
    const cupMatchId = Number.parseInt(
      interaction.customId.slice("cup_provision_ingame:".length),
      10,
    );
    if (!Number.isSafeInteger(cupMatchId) || cupMatchId <= 0) {
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const matchRows = await ctx.db
      .select()
      .from(cupMatches)
      .where(eq(cupMatches.id, cupMatchId))
      .limit(1);
    const match = matchRows[0];
    if (!match || (match.status !== "ready" && match.status !== "in_progress")) {
      await interaction.editReply({
        content: "This match is no longer ready or in progress.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const comp = await findCupByIdentifier(
      ctx.db,
      { competitionId: match.competitionId },
      false,
    );
    if (!comp) {
      await interaction.editReply({
        content: "Cup not found.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const auth = await authorizeCupRetryServer(ctx.db, {
      discordUserId: interaction.user.id,
      competition: comp,
      player1SteamId: match.player1SteamId,
      player2SteamId: match.player2SteamId,
      ownerSteamIds: ctx.env.adminOwnerSteamIds,
    });
    if (!auth.ok) {
      await interaction.editReply({
        content: auth.error,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const vetoRows = await ctx.db
      .select()
      .from(cupMatchVetoes)
      .where(eq(cupMatchVetoes.cupMatchId, match.id))
      .limit(1);
    const veto = vetoRows[0];
    if (veto && veto.venue === "discord" && veto.status !== "pending") {
      await interaction.editReply({
        content:
          "🗳️ Discord map veto is already in progress or completed for this match. Finish the Discord veto to auto-provision onto Map 1.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const res = ctx.competitionCoordinator?.provisionMatchAndNotify
      ? await ctx.competitionCoordinator.provisionMatchAndNotify(
          comp.id,
          match.id,
        )
      : await provisionCupMatchAndNotify(
          {
            db: ctx.db,
            discordClient: ctx.client,
            workerClient: ctx.workerClient,
            env: ctx.env,
            logger: ctx.logger,
          },
          comp.id,
          match.id,
        );

    if (res.alreadyInProgress) {
      await interaction.editReply({
        content:
          "⏳ Server assignment is already in progress for this match. Please wait a moment.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }
    if (res.alreadyAssigned && res.server) {
      await interaction.editReply({
        content: `✅ Server already assigned: **${escapeDiscordMarkdown(res.server.name)}** (\`/connect ${sanitizeInlineCode(res.server.connectAddress)}\`).`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }
    if (!res.server) {
      await interaction.editReply({
        content: `⚠️ Could not assign a server: ${escapeDiscordMarkdown(res.warning ?? "All servers in this cup's regions are busy or offline.")}`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await interaction.editReply({
      content: `✅ Assigned **${escapeDiscordMarkdown(res.server.name)}** for in-game veto (\`/connect ${sanitizeInlineCode(res.server.connectAddress)}\` · steam://connect/${sanitizeInlineCode(res.server.connectAddress)}).`,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (interaction.customId.startsWith("cup_dm_retry:")) {
    const competitionId = Number.parseInt(
      interaction.customId.slice("cup_dm_retry:".length),
      10,
    );
    if (!Number.isSafeInteger(competitionId) || competitionId <= 0) {
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const comp = await findCupByIdentifier(ctx.db, { competitionId }, false);
    if (!comp || comp.status !== "ceremonial_dm") {
      await interaction.editReply({
        content: "Ceremonial DM is not currently active for this cup.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const dmRows = await ctx.db
      .select()
      .from(cupCeremonialDm)
      .where(eq(cupCeremonialDm.competitionId, comp.id))
      .limit(1);
    const dm = dmRows[0];
    if (!dm || (dm.status !== "pending" && dm.status !== "provisioned")) {
      await interaction.editReply({
        content: "Ceremonial DM is not awaiting a server.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const hostAuth = await authorizeLinkedCompetitionHost(ctx.db, {
      discordUserId: interaction.user.id,
      competition: comp,
      ownerSteamIds: ctx.env.adminOwnerSteamIds,
    });
    if (!hostAuth.ok) {
      const steamId = await getLinkedSteamId(ctx.db, interaction.user.id);
      const isCheckedIn =
        steamId && !(await isSteamIdBanned(ctx.db, steamId))
          ? (
              await ctx.db
                .select({ id: cupRegistrations.id })
                .from(cupRegistrations)
                .where(
                  and(
                    eq(cupRegistrations.competitionId, comp.id),
                    eq(cupRegistrations.steamId, steamId),
                    eq(cupRegistrations.status, "checked_in"),
                  ),
                )
                .limit(1)
            ).length > 0
          : false;
      if (!isCheckedIn) {
        await interaction.editReply({
          content: hostAuth.error,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }
    }

    const res = ctx.competitionCoordinator?.provisionCeremonialDmAndNotify
      ? await ctx.competitionCoordinator.provisionCeremonialDmAndNotify(comp.id)
      : await provisionCeremonialDmAndNotify(
          {
            db: ctx.db,
            discordClient: ctx.client,
            workerClient: ctx.workerClient,
            env: ctx.env,
            logger: ctx.logger,
          },
          comp.id,
        );

    if (res.alreadyInProgress) {
      await interaction.editReply({
        content:
          "⏳ Ceremonial DM server assignment is already in progress. Please wait a moment.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }
    if (res.alreadyAssigned && res.server) {
      await interaction.editReply({
        content: `✅ Ceremonial DM server already assigned: **${escapeDiscordMarkdown(res.server.name)}** (\`/connect ${sanitizeInlineCode(res.server.connectAddress)}\`).`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }
    if (!res.server) {
      await interaction.editReply({
        content: `⚠️ Still unable to assign a Ceremonial DM server: ${escapeDiscordMarkdown(res.warning ?? "All servers in this cup's regions are busy or offline.")}`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await interaction.editReply({
      content: `✅ Assigned **${escapeDiscordMarkdown(res.server.name)}** for Ceremonial DM (\`/connect ${sanitizeInlineCode(res.server.connectAddress)}\` · steam://connect/${sanitizeInlineCode(res.server.connectAddress)}).`,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const parts = interaction.customId.split(":");
  if (parts[0] !== "wfr" || parts[1] !== "cup" || !parts[2] || !parts[3]) {
    return;
  }

  const action = parts[2];
  const competitionId = Number.parseInt(parts[3], 10);
  if (!Number.isSafeInteger(competitionId) || competitionId <= 0) {
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (action === "join") {
    const res = await executeCupJoin(ctx, {
      discordUserId: interaction.user.id,
      competitionId,
    });
    await interaction.editReply({
      content: res.replyText,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (action === "leave") {
    const res = await executeCupLeave(ctx, {
      discordUserId: interaction.user.id,
      competitionId,
    });
    await interaction.editReply({
      content: res.replyText,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (action === "checkin") {
    const res = await executeCupCheckIn(ctx, {
      discordUserId: interaction.user.id,
      competitionId,
    });
    await interaction.editReply({
      content: res.replyText,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (action === "retry_server" && parts[4]) {
    const cupMatchId = Number.parseInt(parts[4], 10);
    if (!Number.isSafeInteger(cupMatchId) || cupMatchId <= 0) {
      return;
    }

    const comp = await findCupByIdentifier(
      ctx.db,
      { competitionId },
      false,
    );
    if (!comp) {
      await interaction.editReply({
        content: "Cup not found.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const matchRows = await ctx.db
      .select()
      .from(cupMatches)
      .where(
        and(
          eq(cupMatches.id, cupMatchId),
          eq(cupMatches.competitionId, comp.id),
        ),
      )
      .limit(1);
    const match = matchRows[0];
    if (!match || (match.status !== "ready" && match.status !== "in_progress")) {
      await interaction.editReply({
        content: "This match is no longer ready or in progress.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const auth = await authorizeCupRetryServer(ctx.db, {
      discordUserId: interaction.user.id,
      competition: comp,
      player1SteamId: match.player1SteamId,
      player2SteamId: match.player2SteamId,
      ownerSteamIds: ctx.env.adminOwnerSteamIds,
    });
    if (!auth.ok) {
      await interaction.editReply({
        content: auth.error,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const res = ctx.competitionCoordinator?.provisionMatchAndNotify
      ? await ctx.competitionCoordinator.provisionMatchAndNotify(
          comp.id,
          match.id,
        )
      : await provisionCupMatchAndNotify(
          {
            db: ctx.db,
            discordClient: ctx.client,
            workerClient: ctx.workerClient,
            env: ctx.env,
            logger: ctx.logger,
          },
          comp.id,
          match.id,
        );

    if (res.alreadyInProgress) {
      await interaction.editReply({
        content:
          "⏳ Server assignment is already in progress for this match. Please wait a moment.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (res.alreadyAssigned && res.server) {
      await interaction.editReply({
        content: `✅ Server already assigned: **${escapeDiscordMarkdown(res.server.name)}** (\`/connect ${sanitizeInlineCode(res.server.connectAddress)}\`).`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (!res.server) {
      await interaction.editReply({
        content: `⚠️ Still unable to assign a server: ${escapeDiscordMarkdown(res.warning ?? "All servers in this cup's regions are busy or offline.")}`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    await interaction.editReply({
      content: `✅ Assigned **${escapeDiscordMarkdown(res.server.name)}** (\`/connect ${sanitizeInlineCode(res.server.connectAddress)}\` · steam://connect/${sanitizeInlineCode(res.server.connectAddress)}).`,
      allowedMentions: NO_MENTIONS,
    });
  }
}
