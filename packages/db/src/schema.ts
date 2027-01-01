import { relations, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import type {
  ClipCapturedKill,
  ClipMarkerEntry,
  ClipNearbyEvent,
  CupBestOfRules,
  CupVetoStepRecord,
  CupVodChapter,
  MatchClip,
  MatchLog,
  PickupGametype,
  PlayerHighlights,
  PlayerItems,
  PlayerWeapons,
  XpAwardItem,
  XpCategoryTotals,
} from "@warfork-ranked/shared";

export interface LiveServerPlayer {
  score: number;
  ping: number;
  nameRaw: string;
  nameClean: string;
  team: number | null;
}

export interface PickupOriginChannel {
  serverId: string;
  channelId: string;
  messageId?: string | null;
}

export interface PickupSavedQueueEntry {
  poolScope: string;
  gametype?: PickupGametype;
  region: string;
  mappoolSlug: string | null;
  originServerId: string;
  originChannelId: string;
  joinedAt: string;
}

// 1. servers
export const servers = pgTable(
  "servers",
  {
    id: serial("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    host: text("host").notNull(),
    udpPort: integer("udp_port").notNull().default(44400),
    region: text("region").notNull(),
    sftpEnabled: boolean("sftp_enabled").notNull().default(true),
    sftpPort: integer("sftp_port"),
    sftpUsername: text("sftp_username"),
    sftpBasePath: text("sftp_base_path"),
    sftpHostKeyFingerprint: text("sftp_host_key_fingerprint"),
    apiTokenHash: text("api_token_hash"),
    rconHost: text("rcon_host"),
    rconPasswordEnc: text("rcon_password_enc"),
    installedMaps: text("installed_maps")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    installedMapsSyncedAt: timestamp("installed_maps_synced_at", {
      withTimezone: true,
    }),
    isActive: boolean("is_active").notNull().default(true),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("servers_api_token_hash_uidx").on(table.apiTokenHash),
    index("servers_archived_at_idx").on(table.archivedAt),
    check(
      "servers_region_chk",
      sql`${table.region} ~ '^[a-z0-9][a-z0-9-]{1,31}$'`,
    ),
  ],
);

// 2. players
export const players = pgTable(
  "players",
  {
    steamId: varchar("steam_id", { length: 20 }).primaryKey(),
    latestName: text("latest_name").notNull(),
    latestNameRaw: text("latest_name_raw").notNull(),
    countryCode: varchar("country_code", { length: 2 }),
    steamAvatarHash: varchar("steam_avatar_hash", { length: 40 }),
    steamCountrySyncedAt: timestamp("steam_country_synced_at", {
      withTimezone: true,
    }),
    featuredAchievementId: text("featured_achievement_id"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "players_steam_id_chk",
      sql`${table.steamId} ~ '^[0-9]{17}$' AND (${table.steamId})::bigint >= 76561197960265729 AND (${table.steamId})::bigint <= 76561202255233023`,
    ),
    check(
      "players_country_code_chk",
      sql`${table.countryCode} IS NULL OR ${table.countryCode} ~ '^[A-Z]{2}$'`,
    ),
    check(
      "players_steam_avatar_hash_chk",
      sql`${table.steamAvatarHash} IS NULL OR ${table.steamAvatarHash} ~ '^[0-9a-f]{40}$'`,
    ),
    index("players_steam_country_synced_at_idx").on(table.steamCountrySyncedAt),
  ],
);

// 3. player_aliases
export const playerAliases = pgTable(
  "player_aliases",
  {
    id: serial("id").primaryKey(),
    steamId: varchar("steam_id", { length: 20 })
      .notNull()
      .references(() => players.steamId),
    name: text("name").notNull(),
    nameRaw: text("name_raw").notNull(),
    firstUsedAt: timestamp("first_used_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("player_aliases_steam_id_idx").on(table.steamId),
    uniqueIndex("player_aliases_steam_id_name_raw_uidx").on(
      table.steamId,
      table.nameRaw,
    ),
  ],
);

// 4. matches
export const matches = pgTable(
  "matches",
  {
    id: serial("id").primaryKey(),
    matchUuid: text("match_uuid").notNull(),
    serverId: integer("server_id")
      .notNull()
      .references(() => servers.id),
    region: text("region").notNull(),
    gametype: text("gametype").notNull(),
    gametypeVariant: text("gametype_variant").notNull(),
    mapName: text("map_name").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    overtimeSeconds: integer("overtime_seconds").notNull().default(0),
    forfeit: boolean("forfeit").notNull().default(false),
    winnerTeam: integer("winner_team"),
    isRanked: boolean("is_ranked").notNull().default(true),
    unrankedReason: text("unranked_reason"),
    isHidden: boolean("is_hidden").notNull().default(false),
    adminNote: text("admin_note"),
    demoFilename: text("demo_filename"),
    demoR2Key: text("demo_r2_key"),
    demoSizeBytes: integer("demo_size_bytes"),
    clips: jsonb("clips")
      .$type<MatchClip[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    clipsProcessedAt: timestamp("clips_processed_at", { withTimezone: true }),
    rawJson: jsonb("raw_json").$type<MatchLog>().notNull(),
    ingestedAt: timestamp("ingested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("matches_server_id_match_uuid_uidx").on(
      table.serverId,
      table.matchUuid,
    ),
    index("matches_match_uuid_idx").on(table.matchUuid),
    index("matches_server_id_idx").on(table.serverId),
    index("matches_region_idx").on(table.region),
    index("matches_gametype_idx").on(table.gametype),
    index("matches_map_name_idx").on(table.mapName),
    index("matches_ended_at_idx").on(table.endedAt),
    index("matches_is_hidden_idx").on(table.isHidden),
    index("matches_clips_processed_at_idx").on(table.clipsProcessedAt),
    check(
      "matches_winner_team_chk",
      sql`${table.winnerTeam} IS NULL OR (${table.winnerTeam} >= 0 AND ${table.winnerTeam} <= 16)`,
    ),
    check(
      "matches_region_chk",
      sql`${table.region} ~ '^[a-z0-9][a-z0-9-]{1,31}$'`,
    ),
  ],
);

// 5. match_participants
export const matchParticipants = pgTable(
  "match_participants",
  {
    id: serial("id").primaryKey(),
    matchId: integer("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    steamId: varchar("steam_id", { length: 20 }).references(
      () => players.steamId,
    ),
    teamIndex: integer("team_index").notNull(),
    nameClean: text("name_clean").notNull(),
    nameRaw: text("name_raw").notNull(),
    isBot: boolean("is_bot").notNull().default(false),
    score: integer("score").notNull(),
    frags: integer("frags").notNull(),
    deaths: integer("deaths").notNull(),
    suicides: integer("suicides").notNull().default(0),
    damageGiven: integer("damage_given").notNull().default(0),
    damageTaken: integer("damage_taken").notNull().default(0),
    healthTaken: integer("health_taken").notNull().default(0),
    armorTaken: integer("armor_taken").notNull().default(0),
    itemsJson: jsonb("items_json")
      .$type<Partial<PlayerItems>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    weaponsJson: jsonb("weapons_json")
      .$type<PlayerWeapons>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    highlightsJson: jsonb("highlights_json").$type<PlayerHighlights | null>(),
  },
  (table) => [
    index("match_participants_match_id_idx").on(table.matchId),
    index("match_participants_steam_id_idx").on(table.steamId),
    check(
      "match_participants_steam_id_chk",
      sql`${table.steamId} IS NULL OR (${table.steamId} ~ '^[0-9]{17}$' AND (${table.steamId})::bigint >= 76561197960265729 AND (${table.steamId})::bigint <= 76561202255233023)`,
    ),
  ],
);

// 6. player_ratings
export const playerRatings = pgTable(
  "player_ratings",
  {
    steamId: varchar("steam_id", { length: 20 })
      .notNull()
      .references(() => players.steamId),
    gametype: text("gametype").notNull(),
    seasonId: text("season_id").notNull().default("all-time"),
    region: text("region").notNull(),
    mapName: text("map_name").notNull().default("all"),
    mu: doublePrecision("mu").notNull(),
    sigma: doublePrecision("sigma").notNull(),
    ordinal: doublePrecision("ordinal").notNull(),
    displayRating: integer("display_rating").notNull(),
    peakDisplayRating: integer("peak_display_rating").notNull(),
    matchesPlayed: integer("matches_played").notNull().default(0),
    wins: integer("wins").notNull().default(0),
    losses: integer("losses").notNull().default(0),
    draws: integer("draws").notNull().default(0),
    isProvisional: boolean("is_provisional").notNull().default(true),
    lastMatchAt: timestamp("last_match_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "player_ratings_pk",
      columns: [
        table.steamId,
        table.gametype,
        table.seasonId,
        table.region,
        table.mapName,
      ],
    }),
    index("player_ratings_leaderboard_idx").on(
      table.gametype,
      table.seasonId,
      table.region,
      table.mapName,
      table.isProvisional,
      table.displayRating.desc(),
    ),
    check(
      "player_ratings_region_chk",
      sql`${table.region} ~ '^[a-z0-9][a-z0-9-]{1,31}$'`,
    ),
  ],
);

// 7. rating_history
export const ratingHistory = pgTable(
  "rating_history",
  {
    id: serial("id").primaryKey(),
    matchId: integer("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    steamId: varchar("steam_id", { length: 20 })
      .notNull()
      .references(() => players.steamId),
    gametype: text("gametype").notNull(),
    seasonId: text("season_id").notNull().default("all-time"),
    region: text("region").notNull(),
    mapName: text("map_name").notNull().default("all"),
    muBefore: doublePrecision("mu_before").notNull(),
    sigmaBefore: doublePrecision("sigma_before").notNull(),
    muAfter: doublePrecision("mu_after").notNull(),
    sigmaAfter: doublePrecision("sigma_after").notNull(),
    displayBefore: integer("display_before").notNull(),
    displayAfter: integer("display_after").notNull(),
    displayDelta: integer("display_delta").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("rating_history_match_id_idx").on(table.matchId),
    index("rating_history_steam_id_idx").on(table.steamId),
    index("rating_history_player_region_idx").on(
      table.steamId,
      table.gametype,
      table.seasonId,
      table.region,
      table.mapName,
      table.recordedAt,
    ),
    index("rating_history_match_region_idx").on(
      table.matchId,
      table.region,
      table.mapName,
    ),
    uniqueIndex("rating_history_match_steam_scope_uidx").on(
      table.matchId,
      table.steamId,
      table.gametype,
      table.seasonId,
      table.region,
      table.mapName,
    ),
    check(
      "rating_history_region_chk",
      sql`${table.region} ~ '^[a-z0-9][a-z0-9-]{1,31}$'`,
    ),
  ],
);

// 8. maps
export const maps = pgTable("maps", {
  slug: text("slug").primaryKey(),
  displayName: text("display_name").notNull(),
  author: text("author"),
  gametypes: text("gametypes")
    .array()
    .notNull()
    .default(sql`'{duel}'::text[]`),
  isStock: boolean("is_stock").notNull().default(false),
  pk3Filename: text("pk3_filename"),
  pk3R2Key: text("pk3_r2_key"),
  pk3SizeBytes: integer("pk3_size_bytes"),
  pk3Sha256: text("pk3_sha256"),
  thumbnailR2Key: text("thumbnail_r2_key"),
  notes: text("notes"),
  isActive: boolean("is_active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// 9. live_server_snapshots
export const liveServerSnapshots = pgTable("live_server_snapshots", {
  serverId: integer("server_id")
    .primaryKey()
    .references(() => servers.id, { onDelete: "cascade" }),
  isOnline: boolean("is_online").notNull(),
  hostnameRaw: text("hostname_raw"),
  gametype: text("gametype"),
  mapName: text("map_name"),
  playerCount: integer("player_count").notNull().default(0),
  maxPlayers: integer("max_players").notNull().default(0),
  playersJson: jsonb("players_json")
    .$type<LiveServerPlayer[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  polledAt: timestamp("polled_at", { withTimezone: true }).notNull(),
});

// 10. admin_users
export const adminUsers = pgTable("admin_users", {
  steamId: varchar("steam_id", { length: 20 }).primaryKey(),
  role: text("role").notNull(),
  label: text("label"),
  isActive: boolean("is_active").notNull().default(true),
  addedBySteamId: varchar("added_by_steam_id", { length: 20 }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// 11. admin_sessions
export const adminSessions = pgTable(
  "admin_sessions",
  {
    tokenHash: varchar("token_hash", { length: 64 }).primaryKey(),
    steamId: varchar("steam_id", { length: 20 }).notNull(),
    csrfToken: varchar("csrf_token", { length: 64 }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("admin_sessions_steam_id_idx").on(table.steamId),
    index("admin_sessions_expires_at_idx").on(table.expiresAt),
  ],
);

// 12. admin_audit_logs
export const adminAuditLogs = pgTable(
  "admin_audit_logs",
  {
    id: serial("id").primaryKey(),
    actorSteamId: varchar("actor_steam_id", { length: 20 }).notNull(),
    actorRole: text("actor_role").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    ipAddress: text("ip_address"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("admin_audit_logs_actor_steam_id_idx").on(table.actorSteamId),
    index("admin_audit_logs_created_at_idx").on(table.createdAt),
    index("admin_audit_logs_action_idx").on(table.action),
  ],
);

// 13. admin_jobs
export const adminJobs = pgTable(
  "admin_jobs",
  {
    id: serial("id").primaryKey(),
    type: text("type").notNull(),
    status: text("status").notNull().default("pending"),
    requestedBySteamId: varchar("requested_by_steam_id", { length: 20 }).notNull(),
    targetServerId: integer("target_server_id").references(() => servers.id, {
      onDelete: "set null",
    }),
    paramsJson: jsonb("params_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    resultJson: jsonb("result_json").$type<Record<string, unknown> | null>(),
    errorText: text("error_text"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    workerHeartbeatAt: timestamp("worker_heartbeat_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("admin_jobs_status_created_at_idx").on(table.status, table.createdAt),
    index("admin_jobs_requested_by_idx").on(table.requestedBySteamId),
  ],
);

// 14. player_achievements
export const playerAchievements = pgTable(
  "player_achievements",
  {
    steamId: varchar("steam_id", { length: 20 })
      .notNull()
      .references(() => players.steamId),
    achievementId: text("achievement_id").notNull(),
    matchId: integer("match_id").references(() => matches.id, {
      onDelete: "set null",
    }),
    unlockedAt: timestamp("unlocked_at", { withTimezone: true }).notNull(),
    detail: text("detail").notNull().default(""),
    contextJson: jsonb("context_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (table) => [
    primaryKey({
      name: "player_achievements_pk",
      columns: [table.steamId, table.achievementId],
    }),
    index("player_achievements_match_id_idx").on(table.matchId),
    index("player_achievements_achievement_id_idx").on(table.achievementId),
    index("player_achievements_steam_unlocked_idx").on(
      table.steamId,
      table.unlockedAt,
    ),
  ],
);

// 15. player_bans
export const playerBans = pgTable(
  "player_bans",
  {
    id: serial("id").primaryKey(),
    steamId: varchar("steam_id", { length: 20 }).notNull(),
    hideProfile: boolean("hide_profile").notNull().default(false),
    reason: text("reason"),
    adminNote: text("admin_note"),
    createdBySteamId: varchar("created_by_steam_id", { length: 20 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBySteamId: varchar("revoked_by_steam_id", { length: 20 }),
    revokeReason: text("revoke_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("player_bans_steam_id_idx").on(table.steamId),
    index("player_bans_expires_at_idx").on(table.expiresAt),
    index("player_bans_active_lookup_idx").on(
      table.steamId,
      table.revokedAt,
      table.expiresAt,
    ),
    uniqueIndex("player_bans_unrevoked_steam_uidx")
      .on(table.steamId)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

// 16. player_moderation
export const playerModeration = pgTable("player_moderation", {
  steamId: varchar("steam_id", { length: 20 }).primaryKey(),
  obscureName: boolean("obscure_name").notNull().default(false),
  lockSocials: boolean("lock_socials").notNull().default(false),
  lockProfile: boolean("lock_profile").notNull().default(false),
  displayNameOverride: text("display_name_override"),
  note: text("note"),
  updatedBySteamId: varchar("updated_by_steam_id", { length: 20 }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// 17. slur_rules
export const slurRules = pgTable(
  "slur_rules",
  {
    id: serial("id").primaryKey(),
    term: text("term").notNull(),
    normalizedTerm: text("normalized_term").notNull(),
    category: text("category").notNull().default("custom"),
    matchMode: text("match_mode").notNull().default("substring"),
    isActive: boolean("is_active").notNull().default(true),
    isSeeded: boolean("is_seeded").notNull().default(false),
    createdBySteamId: varchar("created_by_steam_id", { length: 20 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("slur_rules_normalized_mode_uidx").on(
      table.normalizedTerm,
      table.matchMode,
    ),
    index("slur_rules_is_active_idx").on(table.isActive),
  ],
);

// 18. slur_allowlist
export const slurAllowlist = pgTable(
  "slur_allowlist",
  {
    id: serial("id").primaryKey(),
    term: text("term").notNull(),
    normalizedTerm: text("normalized_term").notNull(),
    note: text("note"),
    createdBySteamId: varchar("created_by_steam_id", { length: 20 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("slur_allowlist_normalized_term_uidx").on(table.normalizedTerm),
  ],
);

// 19. moderation_events
export const moderationEvents = pgTable(
  "moderation_events",
  {
    id: serial("id").primaryKey(),
    serverId: integer("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    steamId: varchar("steam_id", { length: 20 }),
    playerNameRaw: text("player_name_raw").notNull(),
    playerNameClean: text("player_name_clean").notNull(),
    channel: text("channel").notNull(),
    offendingText: text("offending_text"),
    matchedRuleId: integer("matched_rule_id").references(() => slurRules.id, {
      onDelete: "set null",
    }),
    matchedTerm: text("matched_term"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("moderation_events_occurred_at_idx").on(table.occurredAt.desc()),
    index("moderation_events_steam_occurred_idx").on(
      table.steamId,
      table.occurredAt.desc(),
    ),
    index("moderation_events_server_occurred_idx").on(
      table.serverId,
      table.occurredAt.desc(),
    ),
  ],
);

// 20. player_sessions (Phase 5 isolated Steam player sessions)
export const playerSessions = pgTable(
  "player_sessions",
  {
    tokenHash: varchar("token_hash", { length: 64 }).primaryKey(),
    steamId: varchar("steam_id", { length: 20 }).notNull(),
    csrfToken: varchar("csrf_token", { length: 64 }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("player_sessions_steam_id_idx").on(table.steamId),
    index("player_sessions_expires_at_idx").on(table.expiresAt),
  ],
);

// 21. clip_permissions
export const clipPermissions = pgTable(
  "clip_permissions",
  {
    steamId: varchar("steam_id", { length: 20 }).primaryKey(),
    canIngameClip: boolean("can_ingame_clip").notNull().default(false),
    allowedExportTiers: text("allowed_export_tiers")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    canExportAnyClip: boolean("can_export_any_clip").notNull().default(false),
    dailyExportLimit: integer("daily_export_limit"),
    note: text("note"),
    updatedBySteamId: varchar("updated_by_steam_id", { length: 20 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("clip_permissions_can_ingame_clip_idx").on(table.canIngameClip),
  ],
);

// 22. clip_render_presets
export const clipRenderPresets = pgTable(
  "clip_render_presets",
  {
    id: serial("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    description: text("description"),
    cfgContent: text("cfg_content").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    updatedBySteamId: varchar("updated_by_steam_id", { length: 20 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("clip_render_presets_single_default_uidx")
      .on(table.isDefault)
      .where(sql`${table.isDefault} = true`),
  ],
);

// 23. clip_hud_assets
export const clipHudAssets = pgTable("clip_hud_assets", {
  id: serial("id").primaryKey(),
  filename: text("filename").notNull().unique(),
  r2Key: text("r2_key").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  sha256: text("sha256").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  uploadedBySteamId: varchar("uploaded_by_steam_id", { length: 20 }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// 24. clips
export const clips = pgTable(
  "clips",
  {
    id: serial("id").primaryKey(),
    matchId: integer("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    clipKey: text("clip_key").notNull().unique(),
    creatorSteamId: varchar("creator_steam_id", { length: 20 }).notNull(),
    povSteamId: varchar("pov_steam_id", { length: 20 }).notNull(),
    povNameRaw: text("pov_name_raw").notNull(),
    povNameClean: text("pov_name_clean").notNull(),
    opponentNameRaw: text("opponent_name_raw"),
    opponentNameClean: text("opponent_name_clean"),
    mapName: text("map_name").notNull(),
    region: text("region").notNull(),
    gametype: text("gametype").notNull(),
    demoDurationSec: doublePrecision("demo_duration_sec").notNull(),
    fightStartSec: doublePrecision("fight_start_sec"),
    markerSec: doublePrecision("marker_sec").notNull(),
    killCount: integer("kill_count").notNull().default(1),
    markersJson: jsonb("markers_json")
      .$type<ClipMarkerEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    source: text("source").notNull(),
    primaryWeapon: text("primary_weapon"),
    capturedKillsJson: jsonb("captured_kills_json")
      .$type<ClipCapturedKill[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    nearbyEventsJson: jsonb("nearby_events_json")
      .$type<ClipNearbyEvent[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    autoStartSec: doublePrecision("auto_start_sec").notNull(),
    autoEndSec: doublePrecision("auto_end_sec").notNull(),
    startSec: doublePrecision("start_sec").notNull(),
    endSec: doublePrecision("end_sec").notNull(),
    previewStatus: text("preview_status").notNull().default("queued"),
    previewR2Key: text("preview_r2_key"),
    previewSizeBytes: integer("preview_size_bytes"),
    thumbnailR2Key: text("thumbnail_r2_key"),
    takeNumber: integer("take_number").notNull().default(0),
    isHidden: boolean("is_hidden").notNull().default(false),
    hiddenBySteamId: varchar("hidden_by_steam_id", { length: 20 }),
    hiddenAt: timestamp("hidden_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("clips_match_id_idx").on(table.matchId),
    index("clips_creator_steam_id_idx").on(table.creatorSteamId),
    index("clips_pov_steam_id_idx").on(table.povSteamId),
    index("clips_map_name_idx").on(table.mapName),
    index("clips_region_idx").on(table.region),
    index("clips_created_at_idx").on(table.createdAt),
    index("clips_preview_status_created_idx").on(
      table.previewStatus,
      table.createdAt,
    ),
    index("clips_public_gallery_idx").on(
      table.isHidden,
      table.createdAt.desc(),
    ),
    index("clips_primary_weapon_idx").on(table.primaryWeapon),
  ],
);

// 25. clip_exports
export const clipExports = pgTable(
  "clip_exports",
  {
    id: serial("id").primaryKey(),
    clipId: integer("clip_id")
      .notNull()
      .references(() => clips.id, { onDelete: "cascade" }),
    requestedBySteamId: varchar("requested_by_steam_id", {
      length: 20,
    }).notNull(),
    tier: text("tier").notNull(),
    presetId: integer("preset_id").references(() => clipRenderPresets.id, {
      onDelete: "set null",
    }),
    startSec: doublePrecision("start_sec").notNull(),
    endSec: doublePrecision("end_sec").notNull(),
    status: text("status").notNull().default("queued"),
    r2Key: text("r2_key"),
    fileSizeBytes: integer("file_size_bytes"),
    errorText: text("error_text"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("clip_exports_clip_id_idx").on(table.clipId),
    index("clip_exports_requested_by_idx").on(table.requestedBySteamId),
    index("clip_exports_expires_at_idx").on(table.expiresAt),
    index("clip_exports_status_expires_idx").on(table.status, table.expiresAt),
    index("clip_exports_user_created_idx").on(
      table.requestedBySteamId,
      table.createdAt.desc(),
    ),
  ],
);

// 26. clip_render_jobs
export const clipRenderJobs = pgTable(
  "clip_render_jobs",
  {
    id: serial("id").primaryKey(),
    jobKind: text("job_kind").notNull(),
    clipId: integer("clip_id")
      .notNull()
      .references(() => clips.id, { onDelete: "cascade" }),
    exportId: integer("export_id").references(() => clipExports.id, {
      onDelete: "cascade",
    }),
    presetId: integer("preset_id").references(() => clipRenderPresets.id, {
      onDelete: "set null",
    }),
    tier: text("tier").notNull(),
    codec: text("codec").notNull(),
    targetMaxBytes: integer("target_max_bytes"),
    startSec: doublePrecision("start_sec").notNull(),
    endSec: doublePrecision("end_sec").notNull(),
    priority: integer("priority").notNull(),
    status: text("status").notNull().default("queued"),
    progressPct: integer("progress_pct").notNull().default(0),
    stageText: text("stage_text"),
    requestedBySteamId: varchar("requested_by_steam_id", { length: 20 }),
    attempts: integer("attempts").notNull().default(0),
    errorText: text("error_text"),
    workerHeartbeatAt: timestamp("worker_heartbeat_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("clip_render_jobs_clip_id_idx").on(table.clipId),
    index("clip_render_jobs_export_id_idx").on(table.exportId),
    index("clip_render_jobs_queue_idx").on(
      table.status,
      table.priority.desc(),
      table.createdAt.asc(),
    ),
  ],
);

// 27. r2_usage_snapshots (worker-measured Cloudflare R2 bucket usage)
export const r2UsageSnapshots = pgTable(
  "r2_usage_snapshots",
  {
    id: serial("id").primaryKey(),
    measuredAt: timestamp("measured_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull(),
    objectCount: integer("object_count").notNull(),
    breakdownJson: jsonb("breakdown_json")
      .$type<Record<string, number>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => [index("r2_usage_snapshots_measured_at_idx").on(t.measuredAt)],
);

// 28. player_profiles (Phase 3 player-editable preferences, isolated from worker-owned players)
export const playerProfiles = pgTable(
  "player_profiles",
  {
    steamId: varchar("steam_id", { length: 20 }).primaryKey(),
    countryCode: varchar("country_code", { length: 2 }),
    countryCodeOverridden: boolean("country_code_overridden")
      .notNull()
      .default(false),
    preferredNameRaw: text("preferred_name_raw"),
    preferredNameClean: text("preferred_name_clean"),
    twitchHandle: text("twitch_handle"),
    youtubeUrl: text("youtube_url"),
    defaultRegion: text("default_region"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "player_profiles_country_code_chk",
      sql`${table.countryCode} IS NULL OR ${table.countryCode} ~ '^[A-Z]{2}$'`,
    ),
    check(
      "player_profiles_default_region_chk",
      sql`${table.defaultRegion} IS NULL OR ${table.defaultRegion} ~ '^[a-z0-9][a-z0-9-]{1,31}$'`,
    ),
  ],
);

// 29. match_review_flags (Phase 3 private player-submitted match review reports)
export const matchReviewFlags = pgTable(
  "match_review_flags",
  {
    id: serial("id").primaryKey(),
    matchId: integer("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    reporterSteamId: varchar("reporter_steam_id", { length: 20 }).notNull(),
    isParticipant: boolean("is_participant").notNull().default(false),
    reason: text("reason").notNull(),
    details: text("details"),
    status: text("status").notNull().default("open"),
    resolvedBySteamId: varchar("resolved_by_steam_id", { length: 20 }),
    resolutionNote: text("resolution_note"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("match_review_flags_match_reporter_uidx").on(
      table.matchId,
      table.reporterSteamId,
    ),
    index("match_review_flags_status_created_idx").on(
      table.status,
      table.createdAt.desc(),
    ),
    index("match_review_flags_reporter_created_idx").on(
      table.reporterSteamId,
      table.createdAt.desc(),
    ),
    index("match_review_flags_match_id_idx").on(table.matchId),
    check(
      "match_review_flags_reason_chk",
      sql`${table.reason} IN ('suspected_cheating', 'win_trading', 'bugged_match', 'abusive_behavior', 'other')`,
    ),
    check(
      "match_review_flags_status_chk",
      sql`${table.status} IN ('open', 'resolved', 'dismissed')`,
    ),
  ],
);

// 30. discord_link_tokens (Phase 3 short-lived single-use SteamID64 ownership proof codes)
export const discordLinkTokens = pgTable(
  "discord_link_tokens",
  {
    id: serial("id").primaryKey(),
    tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
    steamId: varchar("steam_id", { length: 20 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    consumedByDiscordId: varchar("consumed_by_discord_id", { length: 32 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("discord_link_tokens_steam_created_idx").on(
      table.steamId,
      table.createdAt.desc(),
    ),
    index("discord_link_tokens_expires_at_idx").on(table.expiresAt),
  ],
);

// 31. discord_links (Phase 3 private 1:1 SteamID64 <-> Discord account bindings)
export const discordLinks = pgTable("discord_links", {
  steamId: varchar("steam_id", { length: 20 }).primaryKey(),
  discordUserId: varchar("discord_user_id", { length: 32 }).notNull().unique(),
  discordUsername: text("discord_username"),
  linkedAt: timestamp("linked_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// 32. pickup_mappools (Phase 4 staff-managed global cup mappool modifiers)
export const pickupMappools = pgTable(
  "pickup_mappools",
  {
    id: serial("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    displayName: text("display_name").notNull(),
    gametype: text("gametype").notNull().default("duel"),
    mapSlugs: text("map_slugs").array().notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdBySteamId: varchar("created_by_steam_id", { length: 20 }),
    updatedBySteamId: varchar("updated_by_steam_id", { length: 20 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("pickup_mappools_gametype_active_idx").on(
      table.gametype,
      table.isActive,
    ),
  ],
);

// 33. discord_server_configs (Phase 4/4B per-Discord-server defaults & /promote config)
export const discordServerConfigs = pgTable(
  "discord_server_configs",
  {
    discordServerId: varchar("discord_server_id", { length: 32 }).primaryKey(),
    defaultScope: text("default_scope").notNull().default("global"),
    defaultRegion: text("default_region"),
    promoteRoleId: varchar("promote_role_id", { length: 32 }),
    promoteCooldownSec: integer("promote_cooldown_sec").notNull().default(900),
    lastPromotedAt: timestamp("last_promoted_at", { withTimezone: true }),
    unrankedDuelPromoteRoleId: varchar("unranked_duel_promote_role_id", {
      length: 32,
    }),
    unrankedDuelPromoteCooldownSec: integer(
      "unranked_duel_promote_cooldown_sec",
    )
      .notNull()
      .default(900),
    unrankedDuelLastPromotedAt: timestamp("unranked_duel_last_promoted_at", {
      withTimezone: true,
    }),
    unrankedBombPromoteRoleId: varchar("unranked_bomb_promote_role_id", {
      length: 32,
    }),
    unrankedBombPromoteCooldownSec: integer(
      "unranked_bomb_promote_cooldown_sec",
    )
      .notNull()
      .default(900),
    unrankedBombLastPromotedAt: timestamp("unranked_bomb_last_promoted_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "discord_server_configs_unranked_cooldown_chk",
      sql`${table.unrankedDuelPromoteCooldownSec} BETWEEN 300 AND 3600 AND ${table.unrankedBombPromoteCooldownSec} BETWEEN 300 AND 3600`,
    ),
  ],
);

// 34. discord_channel_configs (Phase 4/4B registered pickup & Ranked Match Feed channels)
export const discordChannelConfigs = pgTable(
  "discord_channel_configs",
  {
    channelId: varchar("channel_id", { length: 32 }).primaryKey(),
    discordServerId: varchar("discord_server_id", { length: 32 }).notNull(),
    mode: text("mode").notNull().default("pickup"),
    queueScope: text("queue_scope").notNull().default("global"),
    allowedGametypes: text("allowed_gametypes")
      .array()
      .notNull()
      .default(sql`ARRAY['duel']::text[]`),
    allowedRegions: text("allowed_regions").array(),
    lockedMappool: text("locked_mappool"),
    textCommandsEnabled: boolean("text_commands_enabled")
      .notNull()
      .default(false),
    textPrefix: varchar("text_prefix", { length: 8 }).notNull().default("!"),
    shorthandEnabled: boolean("shorthand_enabled").notNull().default(true),
    stickyPanelEnabled: boolean("sticky_panel_enabled").notNull().default(true),
    stickyMessageId: varchar("sticky_message_id", { length: 32 }),
    feedRegions: text("feed_regions")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("discord_channel_configs_server_idx").on(table.discordServerId),
    check(
      "discord_channel_configs_allowed_gametypes_nonempty_chk",
      sql`cardinality(${table.allowedGametypes}) >= 1`,
    ),
    check(
      "discord_channel_configs_allowed_gametypes_valid_chk",
      sql`${table.allowedGametypes} <@ ARRAY['duel', 'unranked-duel', 'unranked-bomb']::text[]`,
    ),
  ],
);

// 34b. pickup_community_servers (Phase 4B DB-managed community servers for unranked pickups)
export const pickupCommunityServers = pgTable(
  "pickup_community_servers",
  {
    id: serial("id").primaryKey(),
    gametype: text("gametype").notNull(),
    host: text("host").notNull(),
    udpPort: integer("udp_port").notNull(),
    locationLabel: text("location_label").notNull(),
    password: text("password"),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    createdBySteamId: varchar("created_by_steam_id", { length: 20 }),
    updatedBySteamId: varchar("updated_by_steam_id", { length: 20 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("pickup_community_servers_mode_addr_uidx").on(
      table.gametype,
      table.host,
      table.udpPort,
    ),
    index("pickup_community_servers_mode_active_sort_idx").on(
      table.gametype,
      table.isActive,
      table.sortOrder,
    ),
    check(
      "pickup_community_servers_gametype_chk",
      sql`${table.gametype} IN ('unranked-duel', 'unranked-bomb')`,
    ),
    check(
      "pickup_community_servers_port_chk",
      sql`${table.udpPort} BETWEEN 1024 AND 65535`,
    ),
    check(
      "pickup_community_servers_sort_order_chk",
      sql`${table.sortOrder} BETWEEN 0 AND 999`,
    ),
  ],
);

// 35. pickup_user_prefs (Phase 4 per-user pickup preferences)
export const pickupUserPrefs = pgTable("pickup_user_prefs", {
  discordUserId: varchar("discord_user_id", { length: 32 }).primaryKey(),
  autoReady: boolean("auto_ready").notNull().default(false),
  expireMinutes: integer("expire_minutes").notNull().default(60),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// 36. pickup_queue_entries (Phase 4/4B restart-persistent active queue entries)
export const pickupQueueEntries = pgTable(
  "pickup_queue_entries",
  {
    id: serial("id").primaryKey(),
    poolScope: varchar("pool_scope", { length: 32 }).notNull(),
    gametype: text("gametype").notNull().default("duel"),
    region: text("region").notNull(),
    mappoolSlug: text("mappool_slug"),
    discordUserId: varchar("discord_user_id", { length: 32 }).notNull(),
    steamId: varchar("steam_id", { length: 20 }),
    discordDisplayName: text("discord_display_name"),
    originServerId: varchar("origin_server_id", { length: 32 }).notNull(),
    originChannelId: varchar("origin_channel_id", { length: 32 }).notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("pickup_queue_entries_unique_member_uidx").on(
      table.poolScope,
      table.gametype,
      table.region,
      sql`COALESCE(${table.mappoolSlug}, '')`,
      table.discordUserId,
    ),
    index("pickup_queue_entries_user_idx").on(table.discordUserId),
    index("pickup_queue_entries_expires_idx").on(table.expiresAt),
    index("pickup_queue_entries_bucket_idx").on(
      table.poolScope,
      table.gametype,
      table.region,
      table.mappoolSlug,
    ),
  ],
);

// 37. pickup_matches (Phase 4 persistent pickup lifecycle state machine)
export const pickupMatches = pgTable(
  "pickup_matches",
  {
    id: serial("id").primaryKey(),
    poolScope: varchar("pool_scope", { length: 32 }).notNull(),
    gametype: text("gametype").notNull().default("duel"),
    teamCount: integer("team_count").notNull().default(2),
    playersPerTeam: integer("players_per_team").notNull().default(1),
    region: text("region").notNull(),
    mappoolSlug: text("mappool_slug"),
    status: text("status").notNull(),
    pickedMapSlug: text("picked_map_slug"),
    excludedMapSlugs: text("excluded_map_slugs")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    rerollCount: integer("reroll_count").notNull().default(0),
    serverId: integer("server_id").references(() => servers.id, {
      onDelete: "set null",
    }),
    matchId: integer("match_id")
      .unique()
      .references(() => matches.id, { onDelete: "set null" }),
    checkInExpiresAt: timestamp("check_in_expires_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    resultDeliveredAt: timestamp("result_delivered_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    originChannelsJson: jsonb("origin_channels_json")
      .$type<PickupOriginChannel[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("pickup_matches_status_expires_idx").on(table.status, table.expiresAt),
    index("pickup_matches_status_checkin_idx").on(
      table.status,
      table.checkInExpiresAt,
    ),
    index("pickup_matches_status_server_idx").on(table.status, table.serverId),
    index("pickup_matches_status_region_idx").on(table.status, table.region),
    uniqueIndex("pickup_matches_active_server_uidx")
      .on(table.serverId)
      .where(sql`${table.status} = 'active' AND ${table.serverId} IS NOT NULL`),
  ],
);

// 38. pickup_match_players (Phase 4/4B participants & voting state per pickup match)
export const pickupMatchPlayers = pgTable(
  "pickup_match_players",
  {
    pickupMatchId: integer("pickup_match_id")
      .notNull()
      .references(() => pickupMatches.id, { onDelete: "cascade" }),
    discordUserId: varchar("discord_user_id", { length: 32 }).notNull(),
    steamId: varchar("steam_id", { length: 20 }),
    discordDisplayName: text("discord_display_name"),
    teamIndex: integer("team_index").notNull(),
    isReady: boolean("is_ready").notNull().default(false),
    wantsReroll: boolean("wants_reroll").notNull().default(false),
    wantsCancel: boolean("wants_cancel").notNull().default(false),
    ratingBefore: integer("rating_before"),
    isProvisionalBefore: boolean("is_provisional_before"),
    originServerId: varchar("origin_server_id", { length: 32 }).notNull(),
    originChannelId: varchar("origin_channel_id", { length: 32 }).notNull(),
    queueJoinedAt: timestamp("queue_joined_at", { withTimezone: true }),
    savedQueuesJson: jsonb("saved_queues_json")
      .$type<PickupSavedQueueEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
  },
  (table) => [
    primaryKey({
      name: "pickup_match_players_pk",
      columns: [table.pickupMatchId, table.discordUserId],
    }),
    index("pickup_match_players_steam_idx").on(table.steamId),
    index("pickup_match_players_discord_idx").on(table.discordUserId),
  ],
);

// 39. pickup_active_players (DB uniqueness guard: 1 check_in/active pickup per player)
export const pickupActivePlayers = pgTable(
  "pickup_active_players",
  {
    discordUserId: varchar("discord_user_id", { length: 32 }).primaryKey(),
    steamId: varchar("steam_id", { length: 20 }).unique(),
    pickupMatchId: integer("pickup_match_id")
      .notNull()
      .references(() => pickupMatches.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("pickup_active_players_pickup_idx").on(table.pickupMatchId),
  ],
);

// 40. discord_feed_deliveries (Phase 4 Ranked Match Feed idempotency ledger)
export const discordFeedDeliveries = pgTable(
  "discord_feed_deliveries",
  {
    channelId: varchar("channel_id", { length: 32 }).notNull(),
    matchId: integer("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deliveryStatus: text("delivery_status").notNull().default("delivered"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "discord_feed_deliveries_pk",
      columns: [table.channelId, table.matchId],
    }),
  ],
);

// 41. competition_host_permissions (Phase 6 organizer permissions)
export const competitionHostPermissions = pgTable(
  "competition_host_permissions",
  {
    steamId: varchar("steam_id", { length: 20 }).primaryKey(),
    allowedTypes: text("allowed_types")
      .array()
      .notNull()
      .default(sql`'{cup}'::text[]`),
    isActive: boolean("is_active").notNull().default(true),
    maxActiveCompetitions: integer("max_active_competitions")
      .notNull()
      .default(3),
    note: text("note"),
    updatedBySteamId: varchar("updated_by_steam_id", { length: 20 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("competition_host_permissions_active_idx").on(table.isActive),
    check(
      "competition_host_permissions_max_active_chk",
      sql`${table.maxActiveCompetitions} >= 1`,
    ),
  ],
);

// 42. competitions (Phase 6 extensible competition base table)
export const competitions = pgTable(
  "competitions",
  {
    id: serial("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    type: text("type").notNull().default("cup"),
    title: text("title").notNull(),
    description: text("description"),
    gametype: text("gametype").notNull().default("duel"),
    superRegion: text("super_region").notNull(),
    regions: text("regions").array().notNull(),
    mappoolSlugs: text("mappool_slugs").array().notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    status: text("status").notNull().default("draft"),
    createdBySteamId: varchar("created_by_steam_id", { length: 20 }).notNull(),
    winnerSteamId: varchar("winner_steam_id", { length: 20 }),
    runnerUpSteamId: varchar("runner_up_steam_id", { length: 20 }),
    thirdPlaceSteamId: varchar("third_place_steam_id", { length: 20 }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("competitions_status_starts_idx").on(table.status, table.startsAt),
    index("competitions_type_status_starts_idx").on(
      table.type,
      table.status,
      table.startsAt,
    ),
    index("competitions_super_region_status_idx").on(
      table.superRegion,
      table.status,
    ),
    index("competitions_created_by_idx").on(table.createdBySteamId),
    check(
      "competitions_slug_chk",
      sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]{2,47}$'`,
    ),
    check("competitions_type_chk", sql`${table.type} IN ('cup')`),
    check(
      "competitions_super_region_chk",
      sql`${table.superRegion} IN ('eu', 'na')`,
    ),
    check(
      "competitions_regions_nonempty_chk",
      sql`cardinality(${table.regions}) >= 1`,
    ),
    check(
      "competitions_mappool_size_chk",
      sql`cardinality(${table.mappoolSlugs}) >= 1 AND cardinality(${table.mappoolSlugs}) <= 32`,
    ),
    check(
      "competitions_status_chk",
      sql`${table.status} IN ('draft', 'registration', 'check_in', 'check_in_closed', 'ceremonial_dm', 'in_progress', 'completed', 'cancelled')`,
    ),
  ],
);

// 43. competition_admins (Phase 6 per-competition co-admins)
export const competitionAdmins = pgTable(
  "competition_admins",
  {
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    steamId: varchar("steam_id", { length: 20 }).notNull(),
    addedBySteamId: varchar("added_by_steam_id", { length: 20 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "competition_admins_pk",
      columns: [table.competitionId, table.steamId],
    }),
    index("competition_admins_steam_id_idx").on(table.steamId),
  ],
);

// 44. competition_discord_channels (Phase 6 per-competition bound Discord channels)
export const competitionDiscordChannels = pgTable(
  "competition_discord_channels",
  {
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    channelId: varchar("channel_id", { length: 32 }).notNull(),
    discordServerId: varchar("discord_server_id", { length: 32 }).notNull(),
    boundByDiscordId: varchar("bound_by_discord_id", { length: 32 }).notNull(),
    boundBySteamId: varchar("bound_by_steam_id", { length: 20 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "competition_discord_channels_pk",
      columns: [table.competitionId, table.channelId],
    }),
    index("competition_discord_channels_server_idx").on(table.discordServerId),
  ],
);

// 45. competition_event_deliveries (Phase 6 Discord notification idempotency ledger)
export const competitionEventDeliveries = pgTable(
  "competition_event_deliveries",
  {
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    eventKey: text("event_key").notNull(),
    channelId: varchar("channel_id", { length: 32 }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "competition_event_deliveries_pk",
      columns: [table.competitionId, table.eventKey, table.channelId],
    }),
  ],
);

// 46. cup_settings (Phase 6 1v1 Duel Cup format & rule settings)
export const cupSettings = pgTable(
  "cup_settings",
  {
    competitionId: integer("competition_id")
      .primaryKey()
      .references(() => competitions.id, { onDelete: "cascade" }),
    format: text("format").notNull(),
    checkInOpensAt: timestamp("check_in_opens_at", {
      withTimezone: true,
    }).notNull(),
    checkInClosesAt: timestamp("check_in_closes_at", {
      withTimezone: true,
    }).notNull(),
    minPlayers: integer("min_players").notNull().default(4),
    maxPlayers: integer("max_players").notNull().default(32),
    seedingMode: text("seeding_mode").notNull().default("auto_ordinal"),
    allowAnyMapAutoPull: boolean("allow_any_map_auto_pull")
      .notNull()
      .default(false),
    hasThirdPlaceMatch: boolean("has_third_place_match")
      .notNull()
      .default(false),
    grandFinalMode: text("grand_final_mode")
      .notNull()
      .default("bracket_reset"),
    ceremonialDmEnabled: boolean("ceremonial_dm_enabled")
      .notNull()
      .default(false),
    ceremonialDmDeterminesSeeding: boolean("ceremonial_dm_determines_seeding")
      .notNull()
      .default(false),
    ceremonialDmMap: text("ceremonial_dm_map"),
    ceremonialDmTimeLimitMin: integer("ceremonial_dm_time_limit_min")
      .notNull()
      .default(10),
    ceremonialDmMinPlayersGt: integer("ceremonial_dm_min_players_gt"),
    vetoMode: text("veto_mode").notNull().default("none"),
    vetoVenue: text("veto_venue").notNull().default("either"),
    bestOfRulesJson: jsonb("best_of_rules_json")
      .$type<CupBestOfRules>()
      .notNull(),
    autoProvisionServers: boolean("auto_provision_servers")
      .notNull()
      .default(true),
    bracketGeneratedAt: timestamp("bracket_generated_at", {
      withTimezone: true,
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "cup_settings_format_chk",
      sql`${table.format} IN ('single_elim', 'double_elim')`,
    ),
    check(
      "cup_settings_min_players_chk",
      sql`${table.minPlayers} >= 2 AND ${table.minPlayers} <= 128`,
    ),
    check(
      "cup_settings_max_players_chk",
      sql`${table.maxPlayers} >= 2 AND ${table.maxPlayers} <= 128`,
    ),
    check(
      "cup_settings_minmax_chk",
      sql`${table.minPlayers} <= ${table.maxPlayers}`,
    ),
    check(
      "cup_settings_seeding_mode_chk",
      sql`${table.seedingMode} IN ('auto_ordinal', 'manual')`,
    ),
    check(
      "cup_settings_grand_final_mode_chk",
      sql`${table.grandFinalMode} IN ('bracket_reset', 'upper_advantage')`,
    ),
    check(
      "cup_settings_ceremonial_dm_seeding_chk",
      sql`NOT ${table.ceremonialDmDeterminesSeeding} OR ${table.ceremonialDmEnabled}`,
    ),
    check(
      "cup_settings_ceremonial_dm_timelimit_chk",
      sql`${table.ceremonialDmTimeLimitMin} >= 3 AND ${table.ceremonialDmTimeLimitMin} <= 30`,
    ),
    check(
      "cup_settings_ceremonial_dm_min_players_gt_chk",
      sql`${table.ceremonialDmMinPlayersGt} IS NULL OR (${table.ceremonialDmMinPlayersGt} >= 1 AND ${table.ceremonialDmMinPlayersGt} <= 127)`,
    ),
    check(
      "cup_settings_ceremonial_dm_threshold_enabled_chk",
      sql`${table.ceremonialDmMinPlayersGt} IS NULL OR ${table.ceremonialDmEnabled}`,
    ),
    check(
      "cup_settings_veto_mode_chk",
      sql`${table.vetoMode} IN ('none', 'ban_first', 'pick_first')`,
    ),
    check(
      "cup_settings_veto_venue_chk",
      sql`${table.vetoVenue} IN ('either', 'discord_only', 'ingame_only')`,
    ),
  ],
);

// 47. cup_registrations (Phase 6 cup signups, waitlist & check-in records)
export const cupRegistrations = pgTable(
  "cup_registrations",
  {
    id: serial("id").primaryKey(),
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    steamId: varchar("steam_id", { length: 20 }).notNull(),
    status: text("status").notNull(),
    wasWaitlisted: boolean("was_waitlisted").notNull().default(false),
    seed: integer("seed"),
    seedOrdinalSnapshot: doublePrecision("seed_ordinal_snapshot"),
    seedRatingSnapshot: integer("seed_rating_snapshot"),
    seedRegionSnapshot: text("seed_region_snapshot"),
    registeredAt: timestamp("registered_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    checkedInAt: timestamp("checked_in_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("cup_registrations_comp_steam_uidx").on(
      table.competitionId,
      table.steamId,
    ),
    index("cup_registrations_comp_status_reg_idx").on(
      table.competitionId,
      table.status,
      table.registeredAt,
    ),
    index("cup_registrations_steam_id_idx").on(table.steamId),
    check(
      "cup_registrations_status_chk",
      sql`${table.status} IN ('registered', 'waitlisted', 'checked_in', 'no_show', 'withdrawn', 'disqualified')`,
    ),
  ],
);

// 48. cup_matches (Phase 6 bracket series nodes)
export const cupMatches = pgTable(
  "cup_matches",
  {
    id: serial("id").primaryKey(),
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    matchKey: text("match_key").notNull(),
    bracketSection: text("bracket_section").notNull(),
    roundNumber: integer("round_number").notNull(),
    matchOrder: integer("match_order").notNull(),
    stageLabel: text("stage_label").notNull(),
    bestOf: integer("best_of").notNull().default(3),
    player1MapAdvantage: integer("player1_map_advantage").notNull().default(0),
    status: text("status").notNull().default("pending"),
    player1SteamId: varchar("player1_steam_id", { length: 20 }),
    player1Seed: integer("player1_seed"),
    player1Wins: integer("player1_wins").notNull().default(0),
    player2SteamId: varchar("player2_steam_id", { length: 20 }),
    player2Seed: integer("player2_seed"),
    player2Wins: integer("player2_wins").notNull().default(0),
    winnerSteamId: varchar("winner_steam_id", { length: 20 }),
    loserSteamId: varchar("loser_steam_id", { length: 20 }),
    isWalkover: boolean("is_walkover").notNull().default(false),
    manualOverride: boolean("manual_override").notNull().default(false),
    adminNote: text("admin_note"),
    nextWinnerMatchId: integer("next_winner_match_id"),
    nextWinnerSlot: integer("next_winner_slot"),
    nextLoserMatchId: integer("next_loser_match_id"),
    nextLoserSlot: integer("next_loser_slot"),
    serverId: integer("server_id").references(() => servers.id, {
      onDelete: "set null",
    }),
    serverProvisionedAt: timestamp("server_provisioned_at", {
      withTimezone: true,
    }),
    externalVodUrl: text("external_vod_url"),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    readyNotifiedAt: timestamp("ready_notified_at", { withTimezone: true }),
    resultNotifiedAt: timestamp("result_notified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("cup_matches_comp_match_key_uidx").on(
      table.competitionId,
      table.matchKey,
    ),
    index("cup_matches_comp_bracket_round_order_idx").on(
      table.competitionId,
      table.bracketSection,
      table.roundNumber,
      table.matchOrder,
    ),
    index("cup_matches_status_players_idx").on(
      table.status,
      table.player1SteamId,
      table.player2SteamId,
    ),
    uniqueIndex("cup_matches_active_server_uidx")
      .on(table.serverId)
      .where(
        sql`${table.status} IN ('ready', 'in_progress') AND ${table.serverId} IS NOT NULL`,
      ),
    check(
      "cup_matches_bracket_section_chk",
      sql`${table.bracketSection} IN ('winners', 'losers', 'grand_final', 'third_place')`,
    ),
    check("cup_matches_best_of_chk", sql`${table.bestOf} IN (1, 3, 5, 7)`),
    check(
      "cup_matches_player1_map_advantage_chk",
      sql`${table.player1MapAdvantage} IN (0, 1)`,
    ),
    check(
      "cup_matches_status_chk",
      sql`${table.status} IN ('pending', 'ready', 'in_progress', 'completed', 'bye')`,
    ),
    check(
      "cup_matches_next_winner_slot_chk",
      sql`${table.nextWinnerSlot} IS NULL OR ${table.nextWinnerSlot} IN (1, 2)`,
    ),
    check(
      "cup_matches_next_loser_slot_chk",
      sql`${table.nextLoserSlot} IS NULL OR ${table.nextLoserSlot} IN (1, 2)`,
    ),
  ],
);

// 49. cup_match_games (Phase 6 individual map games inside a cup series)
export const cupMatchGames = pgTable(
  "cup_match_games",
  {
    id: serial("id").primaryKey(),
    cupMatchId: integer("cup_match_id")
      .notNull()
      .references(() => cupMatches.id, { onDelete: "cascade" }),
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    gameNumber: integer("game_number").notNull(),
    matchId: integer("match_id")
      .unique()
      .references(() => matches.id, { onDelete: "set null" }),
    mapName: text("map_name"),
    player1Score: integer("player1_score"),
    player2Score: integer("player2_score"),
    winnerSteamId: varchar("winner_steam_id", { length: 20 }).notNull(),
    forfeit: boolean("forfeit").notNull().default(false),
    source: text("source").notNull(),
    recordedBySteamId: varchar("recorded_by_steam_id", { length: 20 }),
    playedAt: timestamp("played_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("cup_match_games_match_game_num_uidx").on(
      table.cupMatchId,
      table.gameNumber,
    ),
    index("cup_match_games_comp_played_at_idx").on(
      table.competitionId,
      table.playedAt.desc(),
    ),
    check(
      "cup_match_games_source_chk",
      sql`${table.source} IN ('auto_pulled', 'manual_linked', 'manual_score')`,
    ),
  ],
);

// 50. cup_vods (Phase 6 stitched full-series VOD render jobs & 7-day R2 artifacts)
export const cupVods = pgTable(
  "cup_vods",
  {
    id: serial("id").primaryKey(),
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    cupMatchId: integer("cup_match_id")
      .notNull()
      .references(() => cupMatches.id, { onDelete: "cascade" }),
    requestedBySteamId: varchar("requested_by_steam_id", {
      length: 20,
    }).notNull(),
    povMode: text("pov_mode").notNull(),
    povSteamId: varchar("pov_steam_id", { length: 20 }),
    tier: text("tier").notNull(),
    codec: text("codec").notNull(),
    presetId: integer("preset_id").references(() => clipRenderPresets.id, {
      onDelete: "set null",
    }),
    includeTitleCards: boolean("include_title_cards").notNull().default(true),
    sourceMatchIds: integer("source_match_ids").array().notNull(),
    status: text("status").notNull().default("queued"),
    progressPct: integer("progress_pct").notNull().default(0),
    stageText: text("stage_text"),
    attempts: integer("attempts").notNull().default(0),
    errorText: text("error_text"),
    workerHeartbeatAt: timestamp("worker_heartbeat_at", { withTimezone: true }),
    r2Key: text("r2_key"),
    fileSizeBytes: bigint("file_size_bytes", { mode: "number" }),
    durationSec: doublePrecision("duration_sec"),
    chaptersJson: jsonb("chapters_json")
      .$type<CupVodChapter[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("cup_vods_status_created_idx").on(
      table.status,
      table.createdAt.asc(),
    ),
    index("cup_vods_match_created_idx").on(
      table.cupMatchId,
      table.createdAt.desc(),
    ),
    index("cup_vods_status_expires_idx").on(table.status, table.expiresAt),
    check(
      "cup_vods_pov_mode_chk",
      sql`${table.povMode} IN ('player1', 'player2', 'auto_chase')`,
    ),
    check("cup_vods_tier_chk", sql`${table.tier} IN ('720p60', '1080p60')`),
    check("cup_vods_codec_chk", sql`${table.codec} IN ('h264', 'hevc')`),
    check(
      "cup_vods_status_chk",
      sql`${table.status} IN ('queued', 'rendering', 'ready', 'failed', 'expired', 'cancelled')`,
    ),
    check(
      "cup_vods_progress_pct_chk",
      sql`${table.progressPct} >= 0 AND ${table.progressPct} <= 100`,
    ),
  ],
);

// 51. cup_ceremonial_dm (Phase 6B ceremonial FFA Deathmatch stage per cup)
export const cupCeremonialDm = pgTable(
  "cup_ceremonial_dm",
  {
    competitionId: integer("competition_id")
      .primaryKey()
      .references(() => competitions.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    mapName: text("map_name").notNull(),
    timeLimitMin: integer("time_limit_min").notNull().default(10),
    serverId: integer("server_id").references(() => servers.id, {
      onDelete: "set null",
    }),
    matchId: integer("match_id")
      .unique()
      .references(() => matches.id, { onDelete: "set null" }),
    manualOverride: boolean("manual_override").notNull().default(false),
    adminNote: text("admin_note"),
    serverProvisionedAt: timestamp("server_provisioned_at", {
      withTimezone: true,
    }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("cup_ceremonial_dm_active_server_uidx")
      .on(table.serverId)
      .where(
        sql`${table.status} IN ('provisioned', 'in_progress') AND ${table.serverId} IS NOT NULL`,
      ),
    check(
      "cup_ceremonial_dm_status_chk",
      sql`${table.status} IN ('pending', 'provisioned', 'in_progress', 'completed', 'skipped')`,
    ),
    check(
      "cup_ceremonial_dm_timelimit_chk",
      sql`${table.timeLimitMin} >= 3 AND ${table.timeLimitMin} <= 30`,
    ),
  ],
);

// 52. cup_ceremonial_dm_results (Phase 6B per-player standings from Ceremonial DM)
export const cupCeremonialDmResults = pgTable(
  "cup_ceremonial_dm_results",
  {
    id: serial("id").primaryKey(),
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    steamId: varchar("steam_id", { length: 20 }).notNull(),
    placement: integer("placement").notNull(),
    score: integer("score").notNull().default(0),
    frags: integer("frags").notNull().default(0),
    deaths: integer("deaths").notNull().default(0),
    suicides: integer("suicides").notNull().default(0),
    damageGiven: integer("damage_given").notNull().default(0),
    source: text("source").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("cup_ceremonial_dm_results_comp_steam_uidx").on(
      table.competitionId,
      table.steamId,
    ),
    index("cup_ceremonial_dm_results_comp_placement_idx").on(
      table.competitionId,
      table.placement,
    ),
    check(
      "cup_ceremonial_dm_results_placement_chk",
      sql`${table.placement} >= 1`,
    ),
    check("cup_ceremonial_dm_results_deaths_chk", sql`${table.deaths} >= 0`),
    check(
      "cup_ceremonial_dm_results_suicides_chk",
      sql`${table.suicides} >= 0`,
    ),
    check(
      "cup_ceremonial_dm_results_damage_given_chk",
      sql`${table.damageGiven} >= 0`,
    ),
    check(
      "cup_ceremonial_dm_results_source_chk",
      sql`${table.source} IN ('auto_pulled', 'manual_linked', 'manual_score')`,
    ),
  ],
);

// 53. cup_match_vetoes (Phase 6B dual-venue coin-toss map veto state per cup series)
export const cupMatchVetoes = pgTable(
  "cup_match_vetoes",
  {
    cupMatchId: integer("cup_match_id")
      .primaryKey()
      .references(() => cupMatches.id, { onDelete: "cascade" }),
    competitionId: integer("competition_id")
      .notNull()
      .references(() => competitions.id, { onDelete: "cascade" }),
    mode: text("mode").notNull(),
    venue: text("venue"),
    status: text("status").notNull().default("pending"),
    poolMaps: text("pool_maps").array().notNull(),
    maxMaps: integer("max_maps").notNull(),
    coinTossWinnerSteamId: varchar("coin_toss_winner_steam_id", {
      length: 20,
    }),
    firstActorSteamId: varchar("first_actor_steam_id", { length: 20 }),
    secondActorSteamId: varchar("second_actor_steam_id", { length: 20 }),
    currentStepIndex: integer("current_step_index").notNull().default(0),
    stepsJson: jsonb("steps_json")
      .$type<CupVetoStepRecord[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    pickedMaps: text("picked_maps")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    bannedMaps: text("banned_maps")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    discordChannelId: varchar("discord_channel_id", { length: 32 }),
    discordThreadId: varchar("discord_thread_id", { length: 32 }),
    discordMessageId: varchar("discord_message_id", { length: 32 }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("cup_match_vetoes_comp_status_idx").on(
      table.competitionId,
      table.status,
    ),
    check(
      "cup_match_vetoes_mode_chk",
      sql`${table.mode} IN ('ban_first', 'pick_first')`,
    ),
    check(
      "cup_match_vetoes_venue_chk",
      sql`${table.venue} IS NULL OR ${table.venue} IN ('discord', 'ingame', 'manual')`,
    ),
    check(
      "cup_match_vetoes_status_chk",
      sql`${table.status} IN ('pending', 'in_progress', 'completed')`,
    ),
    check(
      "cup_match_vetoes_max_maps_chk",
      sql`${table.maxMaps} >= 1 AND ${table.maxMaps} <= 7`,
    ),
    check(
      "cup_match_vetoes_current_step_chk",
      sql`${table.currentStepIndex} >= 0`,
    ),
  ],
);

// 54. player_xp (Phase 7 global materialized XP & level summary per player)
export const playerXp = pgTable(
  "player_xp",
  {
    steamId: varchar("steam_id", { length: 20 })
      .primaryKey()
      .references(() => players.steamId),
    totalXp: bigint("total_xp", { mode: "number" }).notNull().default(0),
    level: integer("level").notNull().default(1),
    matchesXpCount: integer("matches_xp_count").notNull().default(0),
    categoryTotalsJson: jsonb("category_totals_json")
      .$type<XpCategoryTotals>()
      .notNull()
      .default({}),
    lastXpAt: timestamp("last_xp_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("player_xp_leaderboard_idx").on(
      table.totalXp.desc(),
      table.lastXpAt.asc(),
      table.steamId.asc(),
    ),
    check("player_xp_total_xp_nonneg_chk", sql`${table.totalXp} >= 0`),
    check("player_xp_level_min_chk", sql`${table.level} >= 1`),
    check(
      "player_xp_matches_count_nonneg_chk",
      sql`${table.matchesXpCount} >= 0`,
    ),
  ],
);

// 55. xp_events (Phase 7 immutable-on-ingest, deterministically rebuildable XP ledger)
export const xpEvents = pgTable(
  "xp_events",
  {
    id: serial("id").primaryKey(),
    steamId: varchar("steam_id", { length: 20 })
      .notNull()
      .references(() => players.steamId),
    sourceType: text("source_type").notNull(),
    eventKey: text("event_key").notNull(),
    matchId: integer("match_id").references(() => matches.id, {
      onDelete: "cascade",
    }),
    competitionId: integer("competition_id").references(() => competitions.id, {
      onDelete: "cascade",
    }),
    achievementId: text("achievement_id"),
    xpAmount: integer("xp_amount").notNull(),
    levelBefore: integer("level_before").notNull(),
    levelAfter: integer("level_after").notNull(),
    totalXpAfter: bigint("total_xp_after", { mode: "number" }).notNull(),
    breakdownJson: jsonb("breakdown_json")
      .$type<XpAwardItem[]>()
      .notNull()
      .default([]),
    awardedAt: timestamp("awarded_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("xp_events_steam_event_key_uidx").on(
      table.steamId,
      table.eventKey,
    ),
    index("xp_events_steam_awarded_idx").on(
      table.steamId,
      table.awardedAt.desc(),
      table.id.desc(),
    ),
    index("xp_events_match_id_idx").on(table.matchId),
    index("xp_events_competition_id_idx").on(table.competitionId),
    check(
      "xp_events_source_type_chk",
      sql`${table.sourceType} IN ('match', 'achievement', 'cup')`,
    ),
    check("xp_events_amount_pos_chk", sql`${table.xpAmount} > 0`),
    check("xp_events_level_before_min_chk", sql`${table.levelBefore} >= 1`),
    check("xp_events_level_after_min_chk", sql`${table.levelAfter} >= 1`),
    check(
      "xp_events_total_after_nonneg_chk",
      sql`${table.totalXpAfter} >= 0`,
    ),
  ],
);

// 56. player_client_settings (cvarcheck snapshots for smurf & ban-evasion fingerprinting)
export const playerClientSettings = pgTable(
  "player_client_settings",
  {
    id: serial("id").primaryKey(),
    serverId: integer("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    steamId: varchar("steam_id", { length: 20 }).notNull(),
    playerNameRaw: text("player_name_raw").notNull(),
    playerNameClean: text("player_name_clean").notNull(),
    discordIdCvar: text("discord_id_cvar"),
    cvarsJson: jsonb("cvars_json")
      .$type<Record<string, string>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    fingerprintHash: varchar("fingerprint_hash", { length: 64 }).notNull(),
    collectedAt: timestamp("collected_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("player_client_settings_steam_collected_idx").on(
      table.steamId,
      table.collectedAt.desc(),
    ),
    index("player_client_settings_discord_id_cvar_idx").on(table.discordIdCvar),
    index("player_client_settings_fingerprint_hash_idx").on(
      table.fingerprintHash,
    ),
    index("player_client_settings_collected_at_idx").on(
      table.collectedAt.desc(),
    ),
  ],
);

// 57. steam_player_summaries (Steam Web API persona/avatar/country cache, including unplayed cup registrants)
export const steamPlayerSummaries = pgTable(
  "steam_player_summaries",
  {
    steamId: varchar("steam_id", { length: 20 }).primaryKey(),
    personaName: text("persona_name"),
    countryCode: varchar("country_code", { length: 2 }),
    steamAvatarHash: varchar("steam_avatar_hash", { length: 40 }),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "steam_player_summaries_steam_id_chk",
      sql`${table.steamId} ~ '^[0-9]{17}$' AND (${table.steamId})::bigint >= 76561197960265729 AND (${table.steamId})::bigint <= 76561202255233023`,
    ),
    check(
      "steam_player_summaries_country_code_chk",
      sql`${table.countryCode} IS NULL OR ${table.countryCode} ~ '^[A-Z]{2}$'`,
    ),
    check(
      "steam_player_summaries_avatar_hash_chk",
      sql`${table.steamAvatarHash} IS NULL OR ${table.steamAvatarHash} ~ '^[0-9a-f]{40}$'`,
    ),
    index("steam_player_summaries_synced_at_idx").on(table.syncedAt),
  ],
);

// 58. player_account_links (merged alt/smurf SteamID64 -> canonical primary SteamID64)
export const playerAccountLinks = pgTable(
  "player_account_links",
  {
    altSteamId: varchar("alt_steam_id", { length: 20 }).primaryKey(),
    primarySteamId: varchar("primary_steam_id", { length: 20 })
      .notNull()
      .references(() => players.steamId),
    altLastName: text("alt_last_name"),
    reason: text("reason"),
    linkedBySteamId: varchar("linked_by_steam_id", { length: 20 }).notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("player_account_links_primary_steam_id_idx").on(table.primarySteamId),
    check(
      "player_account_links_alt_steam_id_chk",
      sql`${table.altSteamId} ~ '^[0-9]{17}$' AND (${table.altSteamId})::bigint >= 76561197960265729 AND (${table.altSteamId})::bigint <= 76561202255233023`,
    ),
    check(
      "player_account_links_not_self_chk",
      sql`${table.altSteamId} <> ${table.primarySteamId}`,
    ),
  ],
);

// Drizzle Relations
export const serversRelations = relations(servers, ({ many, one }) => ({
  matches: many(matches),
  adminJobs: many(adminJobs),
  moderationEvents: many(moderationEvents),
  clientSettings: many(playerClientSettings),
  liveSnapshot: one(liveServerSnapshots, {
    fields: [servers.id],
    references: [liveServerSnapshots.serverId],
  }),
}));

export const playerClientSettingsRelations = relations(
  playerClientSettings,
  ({ one }) => ({
    server: one(servers, {
      fields: [playerClientSettings.serverId],
      references: [servers.id],
    }),
  }),
);

export const moderationEventsRelations = relations(
  moderationEvents,
  ({ one }) => ({
    server: one(servers, {
      fields: [moderationEvents.serverId],
      references: [servers.id],
    }),
    matchedRule: one(slurRules, {
      fields: [moderationEvents.matchedRuleId],
      references: [slurRules.id],
    }),
  }),
);

export const adminJobsRelations = relations(adminJobs, ({ one }) => ({
  targetServer: one(servers, {
    fields: [adminJobs.targetServerId],
    references: [servers.id],
  }),
}));

export const playersRelations = relations(players, ({ one, many }) => ({
  aliases: many(playerAliases),
  participations: many(matchParticipants),
  ratings: many(playerRatings),
  ratingHistory: many(ratingHistory),
  achievements: many(playerAchievements),
  linkedAccounts: many(playerAccountLinks),
  xp: one(playerXp, {
    fields: [players.steamId],
    references: [playerXp.steamId],
  }),
  xpEvents: many(xpEvents),
}));

export const playerAccountLinksRelations = relations(
  playerAccountLinks,
  ({ one }) => ({
    primaryPlayer: one(players, {
      fields: [playerAccountLinks.primarySteamId],
      references: [players.steamId],
    }),
  }),
);

export const playerAliasesRelations = relations(playerAliases, ({ one }) => ({
  player: one(players, {
    fields: [playerAliases.steamId],
    references: [players.steamId],
  }),
}));

export const matchesRelations = relations(matches, ({ one, many }) => ({
  server: one(servers, {
    fields: [matches.serverId],
    references: [servers.id],
  }),
  participants: many(matchParticipants),
  ratingHistory: many(ratingHistory),
  achievements: many(playerAchievements),
  xpEvents: many(xpEvents),
  clips: many(clips),
  reviewFlags: many(matchReviewFlags),
}));

export const matchReviewFlagsRelations = relations(
  matchReviewFlags,
  ({ one }) => ({
    match: one(matches, {
      fields: [matchReviewFlags.matchId],
      references: [matches.id],
    }),
  }),
);

export const clipsRelations = relations(clips, ({ one, many }) => ({
  match: one(matches, {
    fields: [clips.matchId],
    references: [matches.id],
  }),
  exports: many(clipExports),
  renderJobs: many(clipRenderJobs),
}));

export const clipExportsRelations = relations(clipExports, ({ one, many }) => ({
  clip: one(clips, {
    fields: [clipExports.clipId],
    references: [clips.id],
  }),
  preset: one(clipRenderPresets, {
    fields: [clipExports.presetId],
    references: [clipRenderPresets.id],
  }),
  renderJobs: many(clipRenderJobs),
}));

export const clipRenderJobsRelations = relations(clipRenderJobs, ({ one }) => ({
  clip: one(clips, {
    fields: [clipRenderJobs.clipId],
    references: [clips.id],
  }),
  exportRecord: one(clipExports, {
    fields: [clipRenderJobs.exportId],
    references: [clipExports.id],
  }),
  preset: one(clipRenderPresets, {
    fields: [clipRenderJobs.presetId],
    references: [clipRenderPresets.id],
  }),
}));

export const clipRenderPresetsRelations = relations(
  clipRenderPresets,
  ({ many }) => ({
    exports: many(clipExports),
    renderJobs: many(clipRenderJobs),
  }),
);

export const playerAchievementsRelations = relations(
  playerAchievements,
  ({ one }) => ({
    player: one(players, {
      fields: [playerAchievements.steamId],
      references: [players.steamId],
    }),
    match: one(matches, {
      fields: [playerAchievements.matchId],
      references: [matches.id],
    }),
  }),
);

export const matchParticipantsRelations = relations(
  matchParticipants,
  ({ one }) => ({
    match: one(matches, {
      fields: [matchParticipants.matchId],
      references: [matches.id],
    }),
    player: one(players, {
      fields: [matchParticipants.steamId],
      references: [players.steamId],
    }),
  }),
);

export const playerRatingsRelations = relations(playerRatings, ({ one }) => ({
  player: one(players, {
    fields: [playerRatings.steamId],
    references: [players.steamId],
  }),
}));

export const ratingHistoryRelations = relations(ratingHistory, ({ one }) => ({
  match: one(matches, {
    fields: [ratingHistory.matchId],
    references: [matches.id],
  }),
  player: one(players, {
    fields: [ratingHistory.steamId],
    references: [players.steamId],
  }),
}));

export const liveServerSnapshotsRelations = relations(
  liveServerSnapshots,
  ({ one }) => ({
    server: one(servers, {
      fields: [liveServerSnapshots.serverId],
      references: [servers.id],
    }),
  }),
);

export const pickupMatchesRelations = relations(
  pickupMatches,
  ({ one, many }) => ({
    server: one(servers, {
      fields: [pickupMatches.serverId],
      references: [servers.id],
    }),
    match: one(matches, {
      fields: [pickupMatches.matchId],
      references: [matches.id],
    }),
    players: many(pickupMatchPlayers),
  }),
);

export const pickupMatchPlayersRelations = relations(
  pickupMatchPlayers,
  ({ one }) => ({
    pickupMatch: one(pickupMatches, {
      fields: [pickupMatchPlayers.pickupMatchId],
      references: [pickupMatches.id],
    }),
  }),
);

export const discordFeedDeliveriesRelations = relations(
  discordFeedDeliveries,
  ({ one }) => ({
    match: one(matches, {
      fields: [discordFeedDeliveries.matchId],
      references: [matches.id],
    }),
  }),
);

export const competitionsRelations = relations(
  competitions,
  ({ one, many }) => ({
    admins: many(competitionAdmins),
    discordChannels: many(competitionDiscordChannels),
    eventDeliveries: many(competitionEventDeliveries),
    cupSettings: one(cupSettings, {
      fields: [competitions.id],
      references: [cupSettings.competitionId],
    }),
    registrations: many(cupRegistrations),
    matches: many(cupMatches),
    matchGames: many(cupMatchGames),
    vods: many(cupVods),
    ceremonialDm: one(cupCeremonialDm, {
      fields: [competitions.id],
      references: [cupCeremonialDm.competitionId],
    }),
    ceremonialDmResults: many(cupCeremonialDmResults),
    matchVetoes: many(cupMatchVetoes),
    xpEvents: many(xpEvents),
  }),
);

export const competitionAdminsRelations = relations(
  competitionAdmins,
  ({ one }) => ({
    competition: one(competitions, {
      fields: [competitionAdmins.competitionId],
      references: [competitions.id],
    }),
  }),
);

export const competitionDiscordChannelsRelations = relations(
  competitionDiscordChannels,
  ({ one }) => ({
    competition: one(competitions, {
      fields: [competitionDiscordChannels.competitionId],
      references: [competitions.id],
    }),
  }),
);

export const competitionEventDeliveriesRelations = relations(
  competitionEventDeliveries,
  ({ one }) => ({
    competition: one(competitions, {
      fields: [competitionEventDeliveries.competitionId],
      references: [competitions.id],
    }),
  }),
);

export const cupSettingsRelations = relations(cupSettings, ({ one }) => ({
  competition: one(competitions, {
    fields: [cupSettings.competitionId],
    references: [competitions.id],
  }),
}));

export const cupRegistrationsRelations = relations(
  cupRegistrations,
  ({ one }) => ({
    competition: one(competitions, {
      fields: [cupRegistrations.competitionId],
      references: [competitions.id],
    }),
  }),
);

export const cupMatchesRelations = relations(cupMatches, ({ one, many }) => ({
  competition: one(competitions, {
    fields: [cupMatches.competitionId],
    references: [competitions.id],
  }),
  server: one(servers, {
    fields: [cupMatches.serverId],
    references: [servers.id],
  }),
  games: many(cupMatchGames),
  vods: many(cupVods),
  veto: one(cupMatchVetoes, {
    fields: [cupMatches.id],
    references: [cupMatchVetoes.cupMatchId],
  }),
}));

export const cupMatchGamesRelations = relations(cupMatchGames, ({ one }) => ({
  cupMatch: one(cupMatches, {
    fields: [cupMatchGames.cupMatchId],
    references: [cupMatches.id],
  }),
  competition: one(competitions, {
    fields: [cupMatchGames.competitionId],
    references: [competitions.id],
  }),
  match: one(matches, {
    fields: [cupMatchGames.matchId],
    references: [matches.id],
  }),
}));

export const cupVodsRelations = relations(cupVods, ({ one }) => ({
  competition: one(competitions, {
    fields: [cupVods.competitionId],
    references: [competitions.id],
  }),
  cupMatch: one(cupMatches, {
    fields: [cupVods.cupMatchId],
    references: [cupMatches.id],
  }),
  preset: one(clipRenderPresets, {
    fields: [cupVods.presetId],
    references: [clipRenderPresets.id],
  }),
}));

export const cupCeremonialDmRelations = relations(
  cupCeremonialDm,
  ({ one }) => ({
    competition: one(competitions, {
      fields: [cupCeremonialDm.competitionId],
      references: [competitions.id],
    }),
    server: one(servers, {
      fields: [cupCeremonialDm.serverId],
      references: [servers.id],
    }),
    match: one(matches, {
      fields: [cupCeremonialDm.matchId],
      references: [matches.id],
    }),
  }),
);

export const cupCeremonialDmResultsRelations = relations(
  cupCeremonialDmResults,
  ({ one }) => ({
    competition: one(competitions, {
      fields: [cupCeremonialDmResults.competitionId],
      references: [competitions.id],
    }),
  }),
);

export const cupMatchVetoesRelations = relations(cupMatchVetoes, ({ one }) => ({
  cupMatch: one(cupMatches, {
    fields: [cupMatchVetoes.cupMatchId],
    references: [cupMatches.id],
  }),
  competition: one(competitions, {
    fields: [cupMatchVetoes.competitionId],
    references: [competitions.id],
  }),
}));

export const playerXpRelations = relations(playerXp, ({ one }) => ({
  player: one(players, {
    fields: [playerXp.steamId],
    references: [players.steamId],
  }),
}));

export const xpEventsRelations = relations(xpEvents, ({ one }) => ({
  player: one(players, {
    fields: [xpEvents.steamId],
    references: [players.steamId],
  }),
  match: one(matches, {
    fields: [xpEvents.matchId],
    references: [matches.id],
  }),
  competition: one(competitions, {
    fields: [xpEvents.competitionId],
    references: [competitions.id],
  }),
}));

// Inferred Select & Insert Types
export type Server = typeof servers.$inferSelect;
export type NewServer = typeof servers.$inferInsert;

export type Player = typeof players.$inferSelect;
export type NewPlayer = typeof players.$inferInsert;

export type PlayerAlias = typeof playerAliases.$inferSelect;
export type NewPlayerAlias = typeof playerAliases.$inferInsert;

export type Match = typeof matches.$inferSelect;
export type NewMatch = typeof matches.$inferInsert;

export type MatchParticipant = typeof matchParticipants.$inferSelect;
export type NewMatchParticipant = typeof matchParticipants.$inferInsert;

export type PlayerRating = typeof playerRatings.$inferSelect;
export type NewPlayerRating = typeof playerRatings.$inferInsert;

export type RatingHistory = typeof ratingHistory.$inferSelect;
export type NewRatingHistory = typeof ratingHistory.$inferInsert;

export type GameMap = typeof maps.$inferSelect;
export type NewGameMap = typeof maps.$inferInsert;

export type LiveServerSnapshot = typeof liveServerSnapshots.$inferSelect;
export type NewLiveServerSnapshot = typeof liveServerSnapshots.$inferInsert;

export type AdminUser = typeof adminUsers.$inferSelect;
export type NewAdminUser = typeof adminUsers.$inferInsert;

export type AdminSession = typeof adminSessions.$inferSelect;
export type NewAdminSession = typeof adminSessions.$inferInsert;

export type AdminAuditLog = typeof adminAuditLogs.$inferSelect;
export type NewAdminAuditLog = typeof adminAuditLogs.$inferInsert;

export type AdminJob = typeof adminJobs.$inferSelect;
export type NewAdminJob = typeof adminJobs.$inferInsert;

export type PlayerAchievement = typeof playerAchievements.$inferSelect;
export type NewPlayerAchievement = typeof playerAchievements.$inferInsert;

export type PlayerBan = typeof playerBans.$inferSelect;
export type NewPlayerBan = typeof playerBans.$inferInsert;

export type PlayerModeration = typeof playerModeration.$inferSelect;
export type NewPlayerModeration = typeof playerModeration.$inferInsert;

export type SlurRule = typeof slurRules.$inferSelect;
export type NewSlurRule = typeof slurRules.$inferInsert;

export type SlurAllowlistEntry = typeof slurAllowlist.$inferSelect;
export type NewSlurAllowlistEntry = typeof slurAllowlist.$inferInsert;

export type ModerationEvent = typeof moderationEvents.$inferSelect;
export type NewModerationEvent = typeof moderationEvents.$inferInsert;

export type PlayerSession = typeof playerSessions.$inferSelect;
export type NewPlayerSession = typeof playerSessions.$inferInsert;

export type ClipPermission = typeof clipPermissions.$inferSelect;
export type NewClipPermission = typeof clipPermissions.$inferInsert;

export type ClipRenderPreset = typeof clipRenderPresets.$inferSelect;
export type NewClipRenderPreset = typeof clipRenderPresets.$inferInsert;

export type ClipHudAsset = typeof clipHudAssets.$inferSelect;
export type NewClipHudAsset = typeof clipHudAssets.$inferInsert;

export type Clip = typeof clips.$inferSelect;
export type NewClip = typeof clips.$inferInsert;

export type ClipExport = typeof clipExports.$inferSelect;
export type NewClipExport = typeof clipExports.$inferInsert;

export type ClipRenderJob = typeof clipRenderJobs.$inferSelect;
export type NewClipRenderJob = typeof clipRenderJobs.$inferInsert;
export type R2UsageSnapshot = typeof r2UsageSnapshots.$inferSelect;
export type NewR2UsageSnapshot = typeof r2UsageSnapshots.$inferInsert;

export type PlayerProfile = typeof playerProfiles.$inferSelect;
export type NewPlayerProfile = typeof playerProfiles.$inferInsert;

export type MatchReviewFlag = typeof matchReviewFlags.$inferSelect;
export type NewMatchReviewFlag = typeof matchReviewFlags.$inferInsert;

export type DiscordLinkToken = typeof discordLinkTokens.$inferSelect;
export type NewDiscordLinkToken = typeof discordLinkTokens.$inferInsert;

export type DiscordLink = typeof discordLinks.$inferSelect;
export type NewDiscordLink = typeof discordLinks.$inferInsert;

export type PickupMappool = typeof pickupMappools.$inferSelect;
export type NewPickupMappool = typeof pickupMappools.$inferInsert;

export type DiscordServerConfig = typeof discordServerConfigs.$inferSelect;
export type NewDiscordServerConfig = typeof discordServerConfigs.$inferInsert;

export type DiscordChannelConfig = typeof discordChannelConfigs.$inferSelect;
export type NewDiscordChannelConfig = typeof discordChannelConfigs.$inferInsert;

export type PickupCommunityServer = typeof pickupCommunityServers.$inferSelect;
export type NewPickupCommunityServer =
  typeof pickupCommunityServers.$inferInsert;

export type PickupUserPref = typeof pickupUserPrefs.$inferSelect;
export type NewPickupUserPref = typeof pickupUserPrefs.$inferInsert;

export type PickupQueueEntry = typeof pickupQueueEntries.$inferSelect;
export type NewPickupQueueEntry = typeof pickupQueueEntries.$inferInsert;

export type PickupMatch = typeof pickupMatches.$inferSelect;
export type NewPickupMatch = typeof pickupMatches.$inferInsert;

export type PickupMatchPlayer = typeof pickupMatchPlayers.$inferSelect;
export type NewPickupMatchPlayer = typeof pickupMatchPlayers.$inferInsert;

export type PickupActivePlayer = typeof pickupActivePlayers.$inferSelect;
export type NewPickupActivePlayer = typeof pickupActivePlayers.$inferInsert;

export type DiscordFeedDelivery = typeof discordFeedDeliveries.$inferSelect;
export type NewDiscordFeedDelivery = typeof discordFeedDeliveries.$inferInsert;

export type CompetitionHostPermission =
  typeof competitionHostPermissions.$inferSelect;
export type NewCompetitionHostPermission =
  typeof competitionHostPermissions.$inferInsert;

export type Competition = typeof competitions.$inferSelect;
export type NewCompetition = typeof competitions.$inferInsert;

export type CompetitionAdmin = typeof competitionAdmins.$inferSelect;
export type NewCompetitionAdmin = typeof competitionAdmins.$inferInsert;

export type CompetitionDiscordChannel =
  typeof competitionDiscordChannels.$inferSelect;
export type NewCompetitionDiscordChannel =
  typeof competitionDiscordChannels.$inferInsert;

export type CompetitionEventDelivery =
  typeof competitionEventDeliveries.$inferSelect;
export type NewCompetitionEventDelivery =
  typeof competitionEventDeliveries.$inferInsert;

export type CupSetting = typeof cupSettings.$inferSelect;
export type NewCupSetting = typeof cupSettings.$inferInsert;

export type CupRegistration = typeof cupRegistrations.$inferSelect;
export type NewCupRegistration = typeof cupRegistrations.$inferInsert;

export type CupMatch = typeof cupMatches.$inferSelect;
export type NewCupMatch = typeof cupMatches.$inferInsert;

export type CupMatchGame = typeof cupMatchGames.$inferSelect;
export type NewCupMatchGame = typeof cupMatchGames.$inferInsert;

export type CupVod = typeof cupVods.$inferSelect;
export type NewCupVod = typeof cupVods.$inferInsert;

export type CupCeremonialDm = typeof cupCeremonialDm.$inferSelect;
export type NewCupCeremonialDm = typeof cupCeremonialDm.$inferInsert;

export type CupCeremonialDmResult = typeof cupCeremonialDmResults.$inferSelect;
export type NewCupCeremonialDmResult =
  typeof cupCeremonialDmResults.$inferInsert;

export type CupMatchVeto = typeof cupMatchVetoes.$inferSelect;
export type NewCupMatchVeto = typeof cupMatchVetoes.$inferInsert;

export type PlayerXp = typeof playerXp.$inferSelect;
export type NewPlayerXp = typeof playerXp.$inferInsert;

export type XpEvent = typeof xpEvents.$inferSelect;
export type NewXpEvent = typeof xpEvents.$inferInsert;

export type PlayerClientSettings = typeof playerClientSettings.$inferSelect;
export type NewPlayerClientSettings = typeof playerClientSettings.$inferInsert;

export type SteamPlayerSummaryRow = typeof steamPlayerSummaries.$inferSelect;
export type NewSteamPlayerSummaryRow = typeof steamPlayerSummaries.$inferInsert;

export type PlayerAccountLink = typeof playerAccountLinks.$inferSelect;
export type NewPlayerAccountLink = typeof playerAccountLinks.$inferInsert;
