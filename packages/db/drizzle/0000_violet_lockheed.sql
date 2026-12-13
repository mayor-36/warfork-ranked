CREATE TABLE "live_server_snapshots" (
	"server_id" integer PRIMARY KEY NOT NULL,
	"is_online" boolean NOT NULL,
	"hostname_raw" text,
	"gametype" text,
	"map_name" text,
	"player_count" integer DEFAULT 0 NOT NULL,
	"max_players" integer DEFAULT 0 NOT NULL,
	"players_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"polled_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "maps" (
	"slug" text PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"author" text,
	"gametypes" text[] DEFAULT '{duel}'::text[] NOT NULL,
	"is_stock" boolean DEFAULT false NOT NULL,
	"pk3_filename" text,
	"pk3_r2_key" text,
	"pk3_size_bytes" integer,
	"pk3_sha256" text,
	"thumbnail_r2_key" text,
	"notes" text
);
--> statement-breakpoint
CREATE TABLE "match_participants" (
	"id" serial PRIMARY KEY NOT NULL,
	"match_id" integer NOT NULL,
	"steam_id" varchar(20),
	"team_index" integer NOT NULL,
	"name_clean" text NOT NULL,
	"name_raw" text NOT NULL,
	"is_bot" boolean DEFAULT false NOT NULL,
	"score" integer NOT NULL,
	"frags" integer NOT NULL,
	"deaths" integer NOT NULL,
	"suicides" integer DEFAULT 0 NOT NULL,
	"damage_given" integer DEFAULT 0 NOT NULL,
	"damage_taken" integer DEFAULT 0 NOT NULL,
	"health_taken" integer DEFAULT 0 NOT NULL,
	"armor_taken" integer DEFAULT 0 NOT NULL,
	"items_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"weapons_json" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "matches" (
	"id" serial PRIMARY KEY NOT NULL,
	"match_uuid" text NOT NULL,
	"server_id" integer NOT NULL,
	"gametype" text NOT NULL,
	"gametype_variant" text NOT NULL,
	"map_name" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"duration_seconds" integer NOT NULL,
	"overtime_seconds" integer DEFAULT 0 NOT NULL,
	"forfeit" boolean DEFAULT false NOT NULL,
	"winner_team" integer,
	"is_ranked" boolean DEFAULT true NOT NULL,
	"unranked_reason" text,
	"demo_filename" text,
	"demo_r2_key" text,
	"demo_size_bytes" integer,
	"clips" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"raw_json" jsonb NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "matches_match_uuid_unique" UNIQUE("match_uuid")
);
--> statement-breakpoint
CREATE TABLE "player_aliases" (
	"id" serial PRIMARY KEY NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"name" text NOT NULL,
	"name_raw" text NOT NULL,
	"first_used_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "player_ratings" (
	"steam_id" varchar(20) NOT NULL,
	"gametype" text NOT NULL,
	"season_id" text DEFAULT 'all-time' NOT NULL,
	"mu" double precision NOT NULL,
	"sigma" double precision NOT NULL,
	"ordinal" double precision NOT NULL,
	"display_rating" integer NOT NULL,
	"peak_display_rating" integer NOT NULL,
	"matches_played" integer DEFAULT 0 NOT NULL,
	"wins" integer DEFAULT 0 NOT NULL,
	"losses" integer DEFAULT 0 NOT NULL,
	"draws" integer DEFAULT 0 NOT NULL,
	"is_provisional" boolean DEFAULT true NOT NULL,
	"last_match_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_ratings_pk" PRIMARY KEY("steam_id","gametype","season_id")
);
--> statement-breakpoint
CREATE TABLE "players" (
	"steam_id" varchar(20) PRIMARY KEY NOT NULL,
	"latest_name" text NOT NULL,
	"latest_name_raw" text NOT NULL,
	"country_code" varchar(2),
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rating_history" (
	"id" serial PRIMARY KEY NOT NULL,
	"match_id" integer NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"gametype" text NOT NULL,
	"season_id" text DEFAULT 'all-time' NOT NULL,
	"mu_before" double precision NOT NULL,
	"sigma_before" double precision NOT NULL,
	"mu_after" double precision NOT NULL,
	"sigma_after" double precision NOT NULL,
	"display_before" integer NOT NULL,
	"display_after" integer NOT NULL,
	"display_delta" integer NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "servers" (
	"id" serial PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"host" text NOT NULL,
	"udp_port" integer DEFAULT 44400 NOT NULL,
	"region" text NOT NULL,
	"sftp_enabled" boolean DEFAULT true NOT NULL,
	"sftp_base_path" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "servers_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "live_server_snapshots" ADD CONSTRAINT "live_server_snapshots_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_participants" ADD CONSTRAINT "match_participants_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_participants" ADD CONSTRAINT "match_participants_steam_id_players_steam_id_fk" FOREIGN KEY ("steam_id") REFERENCES "public"."players"("steam_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_aliases" ADD CONSTRAINT "player_aliases_steam_id_players_steam_id_fk" FOREIGN KEY ("steam_id") REFERENCES "public"."players"("steam_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_ratings" ADD CONSTRAINT "player_ratings_steam_id_players_steam_id_fk" FOREIGN KEY ("steam_id") REFERENCES "public"."players"("steam_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rating_history" ADD CONSTRAINT "rating_history_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rating_history" ADD CONSTRAINT "rating_history_steam_id_players_steam_id_fk" FOREIGN KEY ("steam_id") REFERENCES "public"."players"("steam_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "match_participants_match_id_idx" ON "match_participants" USING btree ("match_id");--> statement-breakpoint
CREATE INDEX "match_participants_steam_id_idx" ON "match_participants" USING btree ("steam_id");--> statement-breakpoint
CREATE INDEX "matches_server_id_idx" ON "matches" USING btree ("server_id");--> statement-breakpoint
CREATE INDEX "matches_gametype_idx" ON "matches" USING btree ("gametype");--> statement-breakpoint
CREATE INDEX "matches_map_name_idx" ON "matches" USING btree ("map_name");--> statement-breakpoint
CREATE INDEX "matches_ended_at_idx" ON "matches" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "player_aliases_steam_id_idx" ON "player_aliases" USING btree ("steam_id");--> statement-breakpoint
CREATE UNIQUE INDEX "player_aliases_steam_id_name_raw_uidx" ON "player_aliases" USING btree ("steam_id","name_raw");--> statement-breakpoint
CREATE INDEX "player_ratings_leaderboard_idx" ON "player_ratings" USING btree ("gametype","season_id","is_provisional","display_rating" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "rating_history_match_id_idx" ON "rating_history" USING btree ("match_id");--> statement-breakpoint
CREATE INDEX "rating_history_steam_id_idx" ON "rating_history" USING btree ("steam_id");