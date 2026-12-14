import { relations, sql } from "drizzle-orm";
import {
  boolean,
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
  MatchClip,
  MatchLog,
  PlayerItems,
  PlayerWeapons,
} from "@warfork-ranked/shared";

export interface LiveServerPlayer {
  score: number;
  ping: number;
  nameRaw: string;
  nameClean: string;
  team: number | null;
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
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("servers_api_token_hash_uidx").on(table.apiTokenHash),
  ],
);

// 2. players
export const players = pgTable("players", {
  steamId: varchar("steam_id", { length: 20 }).primaryKey(),
  latestName: text("latest_name").notNull(),
  latestNameRaw: text("latest_name_raw").notNull(),
  countryCode: varchar("country_code", { length: 2 }),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
});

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
    matchUuid: text("match_uuid").notNull().unique(),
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
    demoFilename: text("demo_filename"),
    demoR2Key: text("demo_r2_key"),
    demoSizeBytes: integer("demo_size_bytes"),
    clips: jsonb("clips")
      .$type<MatchClip[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    rawJson: jsonb("raw_json").$type<MatchLog>().notNull(),
    ingestedAt: timestamp("ingested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("matches_server_id_idx").on(table.serverId),
    index("matches_region_idx").on(table.region),
    index("matches_gametype_idx").on(table.gametype),
    index("matches_map_name_idx").on(table.mapName),
    index("matches_ended_at_idx").on(table.endedAt),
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
  },
  (table) => [
    index("match_participants_match_id_idx").on(table.matchId),
    index("match_participants_steam_id_idx").on(table.steamId),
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
});

// 9. live_server_snapshots
export const liveServerSnapshots = pgTable("live_server_snapshots", {
  serverId: integer("server_id")
    .primaryKey()
    .references(() => servers.id),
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

// Drizzle Relations
export const serversRelations = relations(servers, ({ many, one }) => ({
  matches: many(matches),
  liveSnapshot: one(liveServerSnapshots, {
    fields: [servers.id],
    references: [liveServerSnapshots.serverId],
  }),
}));

export const playersRelations = relations(players, ({ many }) => ({
  aliases: many(playerAliases),
  participations: many(matchParticipants),
  ratings: many(playerRatings),
  ratingHistory: many(ratingHistory),
}));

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
}));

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
