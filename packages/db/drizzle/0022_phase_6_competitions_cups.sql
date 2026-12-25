CREATE TABLE IF NOT EXISTS "competition_host_permissions" (
	"steam_id" varchar(20) PRIMARY KEY NOT NULL,
	"allowed_types" text[] DEFAULT '{cup}'::text[] NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"max_active_competitions" integer DEFAULT 3 NOT NULL,
	"note" text,
	"updated_by_steam_id" varchar(20),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "competition_host_permissions_max_active_chk" CHECK ("max_active_competitions" >= 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "competition_host_permissions_active_idx" ON "competition_host_permissions" USING btree ("is_active");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "competitions" (
	"id" serial PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"type" text DEFAULT 'cup' NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"gametype" text DEFAULT 'duel' NOT NULL,
	"super_region" text NOT NULL,
	"regions" text[] NOT NULL,
	"mappool_slugs" text[] NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by_steam_id" varchar(20) NOT NULL,
	"winner_steam_id" varchar(20),
	"runner_up_steam_id" varchar(20),
	"third_place_steam_id" varchar(20),
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "competitions_slug_unique" UNIQUE("slug"),
	CONSTRAINT "competitions_slug_chk" CHECK ("slug" ~ '^[a-z0-9][a-z0-9-]{2,47}$'),
	CONSTRAINT "competitions_type_chk" CHECK ("type" IN ('cup')),
	CONSTRAINT "competitions_super_region_chk" CHECK ("super_region" IN ('eu', 'na')),
	CONSTRAINT "competitions_regions_nonempty_chk" CHECK (cardinality("regions") >= 1),
	CONSTRAINT "competitions_mappool_size_chk" CHECK (cardinality("mappool_slugs") >= 1 AND cardinality("mappool_slugs") <= 32),
	CONSTRAINT "competitions_status_chk" CHECK ("status" IN ('draft', 'registration', 'check_in', 'check_in_closed', 'in_progress', 'completed', 'cancelled'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "competitions_status_starts_idx" ON "competitions" USING btree ("status","starts_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "competitions_type_status_starts_idx" ON "competitions" USING btree ("type","status","starts_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "competitions_super_region_status_idx" ON "competitions" USING btree ("super_region","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "competitions_created_by_idx" ON "competitions" USING btree ("created_by_steam_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "competition_admins" (
	"competition_id" integer NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"added_by_steam_id" varchar(20) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "competition_admins_pk" PRIMARY KEY("competition_id","steam_id"),
	CONSTRAINT "competition_admins_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "competition_admins_steam_id_idx" ON "competition_admins" USING btree ("steam_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "competition_discord_channels" (
	"competition_id" integer NOT NULL,
	"channel_id" varchar(32) NOT NULL,
	"discord_server_id" varchar(32) NOT NULL,
	"bound_by_discord_id" varchar(32) NOT NULL,
	"bound_by_steam_id" varchar(20) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "competition_discord_channels_pk" PRIMARY KEY("competition_id","channel_id"),
	CONSTRAINT "competition_discord_channels_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "competition_discord_channels_server_idx" ON "competition_discord_channels" USING btree ("discord_server_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "competition_event_deliveries" (
	"competition_id" integer NOT NULL,
	"event_key" text NOT NULL,
	"channel_id" varchar(32) NOT NULL,
	"delivered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "competition_event_deliveries_pk" PRIMARY KEY("competition_id","event_key","channel_id"),
	CONSTRAINT "competition_event_deliveries_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cup_settings" (
	"competition_id" integer PRIMARY KEY NOT NULL,
	"format" text NOT NULL,
	"check_in_opens_at" timestamp with time zone NOT NULL,
	"check_in_closes_at" timestamp with time zone NOT NULL,
	"min_players" integer DEFAULT 4 NOT NULL,
	"max_players" integer DEFAULT 32 NOT NULL,
	"seeding_mode" text DEFAULT 'auto_ordinal' NOT NULL,
	"allow_any_map_auto_pull" boolean DEFAULT false NOT NULL,
	"has_third_place_match" boolean DEFAULT false NOT NULL,
	"grand_final_reset" boolean DEFAULT true NOT NULL,
	"best_of_rules_json" jsonb NOT NULL,
	"auto_provision_servers" boolean DEFAULT true NOT NULL,
	"bracket_generated_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cup_settings_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_settings_format_chk" CHECK ("format" IN ('single_elim', 'double_elim')),
	CONSTRAINT "cup_settings_min_players_chk" CHECK ("min_players" >= 2 AND "min_players" <= 128),
	CONSTRAINT "cup_settings_max_players_chk" CHECK ("max_players" >= 2 AND "max_players" <= 128),
	CONSTRAINT "cup_settings_minmax_chk" CHECK ("min_players" <= "max_players"),
	CONSTRAINT "cup_settings_seeding_mode_chk" CHECK ("seeding_mode" IN ('auto_ordinal', 'manual'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cup_registrations" (
	"id" serial PRIMARY KEY NOT NULL,
	"competition_id" integer NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"status" text NOT NULL,
	"was_waitlisted" boolean DEFAULT false NOT NULL,
	"seed" integer,
	"seed_ordinal_snapshot" double precision,
	"seed_rating_snapshot" integer,
	"seed_region_snapshot" text,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_in_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cup_registrations_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_registrations_status_chk" CHECK ("status" IN ('registered', 'waitlisted', 'checked_in', 'no_show', 'withdrawn', 'disqualified'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cup_registrations_comp_steam_uidx" ON "cup_registrations" USING btree ("competition_id","steam_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_registrations_comp_status_reg_idx" ON "cup_registrations" USING btree ("competition_id","status","registered_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_registrations_steam_id_idx" ON "cup_registrations" USING btree ("steam_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cup_matches" (
	"id" serial PRIMARY KEY NOT NULL,
	"competition_id" integer NOT NULL,
	"match_key" text NOT NULL,
	"bracket_section" text NOT NULL,
	"round_number" integer NOT NULL,
	"match_order" integer NOT NULL,
	"stage_label" text NOT NULL,
	"best_of" integer DEFAULT 3 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"player1_steam_id" varchar(20),
	"player1_seed" integer,
	"player1_wins" integer DEFAULT 0 NOT NULL,
	"player2_steam_id" varchar(20),
	"player2_seed" integer,
	"player2_wins" integer DEFAULT 0 NOT NULL,
	"winner_steam_id" varchar(20),
	"loser_steam_id" varchar(20),
	"is_walkover" boolean DEFAULT false NOT NULL,
	"manual_override" boolean DEFAULT false NOT NULL,
	"admin_note" text,
	"next_winner_match_id" integer,
	"next_winner_slot" integer,
	"next_loser_match_id" integer,
	"next_loser_slot" integer,
	"server_id" integer,
	"server_provisioned_at" timestamp with time zone,
	"external_vod_url" text,
	"ready_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"ready_notified_at" timestamp with time zone,
	"result_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cup_matches_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_matches_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "cup_matches_bracket_section_chk" CHECK ("bracket_section" IN ('winners', 'losers', 'grand_final', 'third_place')),
	CONSTRAINT "cup_matches_best_of_chk" CHECK ("best_of" IN (1, 3, 5)),
	CONSTRAINT "cup_matches_status_chk" CHECK ("status" IN ('pending', 'ready', 'in_progress', 'completed', 'bye')),
	CONSTRAINT "cup_matches_next_winner_slot_chk" CHECK ("next_winner_slot" IS NULL OR "next_winner_slot" IN (1, 2)),
	CONSTRAINT "cup_matches_next_loser_slot_chk" CHECK ("next_loser_slot" IS NULL OR "next_loser_slot" IN (1, 2))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cup_matches_comp_match_key_uidx" ON "cup_matches" USING btree ("competition_id","match_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_matches_comp_bracket_round_order_idx" ON "cup_matches" USING btree ("competition_id","bracket_section","round_number","match_order");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_matches_status_players_idx" ON "cup_matches" USING btree ("status","player1_steam_id","player2_steam_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cup_matches_active_server_uidx" ON "cup_matches" USING btree ("server_id") WHERE "status" IN ('ready', 'in_progress') AND "server_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cup_match_games" (
	"id" serial PRIMARY KEY NOT NULL,
	"cup_match_id" integer NOT NULL,
	"competition_id" integer NOT NULL,
	"game_number" integer NOT NULL,
	"match_id" integer,
	"map_name" text,
	"player1_score" integer,
	"player2_score" integer,
	"winner_steam_id" varchar(20) NOT NULL,
	"forfeit" boolean DEFAULT false NOT NULL,
	"source" text NOT NULL,
	"recorded_by_steam_id" varchar(20),
	"played_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cup_match_games_match_id_unique" UNIQUE("match_id"),
	CONSTRAINT "cup_match_games_cup_match_id_cup_matches_id_fk" FOREIGN KEY ("cup_match_id") REFERENCES "public"."cup_matches"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_match_games_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_match_games_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "cup_match_games_source_chk" CHECK ("source" IN ('auto_pulled', 'manual_linked', 'manual_score'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cup_match_games_match_game_num_uidx" ON "cup_match_games" USING btree ("cup_match_id","game_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_match_games_comp_played_at_idx" ON "cup_match_games" USING btree ("competition_id","played_at" DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cup_vods" (
	"id" serial PRIMARY KEY NOT NULL,
	"competition_id" integer NOT NULL,
	"cup_match_id" integer NOT NULL,
	"requested_by_steam_id" varchar(20) NOT NULL,
	"pov_mode" text NOT NULL,
	"pov_steam_id" varchar(20),
	"tier" text NOT NULL,
	"codec" text NOT NULL,
	"preset_id" integer,
	"include_title_cards" boolean DEFAULT true NOT NULL,
	"source_match_ids" integer[] NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"progress_pct" integer DEFAULT 0 NOT NULL,
	"stage_text" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error_text" text,
	"worker_heartbeat_at" timestamp with time zone,
	"r2_key" text,
	"file_size_bytes" bigint,
	"duration_sec" double precision,
	"chapters_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "cup_vods_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_vods_cup_match_id_cup_matches_id_fk" FOREIGN KEY ("cup_match_id") REFERENCES "public"."cup_matches"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_vods_preset_id_clip_render_presets_id_fk" FOREIGN KEY ("preset_id") REFERENCES "public"."clip_render_presets"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "cup_vods_pov_mode_chk" CHECK ("pov_mode" IN ('player1', 'player2', 'auto_chase')),
	CONSTRAINT "cup_vods_tier_chk" CHECK ("tier" IN ('720p60', '1080p60')),
	CONSTRAINT "cup_vods_codec_chk" CHECK ("codec" IN ('h264', 'hevc')),
	CONSTRAINT "cup_vods_status_chk" CHECK ("status" IN ('queued', 'rendering', 'ready', 'failed', 'expired', 'cancelled')),
	CONSTRAINT "cup_vods_progress_pct_chk" CHECK ("progress_pct" >= 0 AND "progress_pct" <= 100)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_vods_status_created_idx" ON "cup_vods" USING btree ("status","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_vods_match_created_idx" ON "cup_vods" USING btree ("cup_match_id","created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_vods_status_expires_idx" ON "cup_vods" USING btree ("status","expires_at");
