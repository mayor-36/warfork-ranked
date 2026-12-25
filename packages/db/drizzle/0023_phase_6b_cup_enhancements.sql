ALTER TABLE "competitions" DROP CONSTRAINT IF EXISTS "competitions_status_chk";
--> statement-breakpoint
ALTER TABLE "competitions" ADD CONSTRAINT "competitions_status_chk" CHECK ("status" IN ('draft', 'registration', 'check_in', 'check_in_closed', 'ceremonial_dm', 'in_progress', 'completed', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD COLUMN IF NOT EXISTS "grand_final_mode" text DEFAULT 'bracket_reset' NOT NULL;
--> statement-breakpoint
UPDATE "cup_settings" SET "grand_final_mode" = CASE WHEN "grand_final_reset" THEN 'bracket_reset' ELSE 'upper_advantage' END;
--> statement-breakpoint
ALTER TABLE "cup_settings" DROP COLUMN IF EXISTS "grand_final_reset";
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD COLUMN IF NOT EXISTS "ceremonial_dm_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD COLUMN IF NOT EXISTS "ceremonial_dm_determines_seeding" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD COLUMN IF NOT EXISTS "ceremonial_dm_map" text;
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD COLUMN IF NOT EXISTS "ceremonial_dm_time_limit_min" integer DEFAULT 10 NOT NULL;
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD COLUMN IF NOT EXISTS "veto_mode" text DEFAULT 'none' NOT NULL;
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD COLUMN IF NOT EXISTS "veto_venue" text DEFAULT 'either' NOT NULL;
--> statement-breakpoint
ALTER TABLE "cup_settings" DROP CONSTRAINT IF EXISTS "cup_settings_grand_final_mode_chk";
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD CONSTRAINT "cup_settings_grand_final_mode_chk" CHECK ("grand_final_mode" IN ('bracket_reset', 'upper_advantage'));
--> statement-breakpoint
ALTER TABLE "cup_settings" DROP CONSTRAINT IF EXISTS "cup_settings_ceremonial_dm_seeding_chk";
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD CONSTRAINT "cup_settings_ceremonial_dm_seeding_chk" CHECK (NOT "ceremonial_dm_determines_seeding" OR "ceremonial_dm_enabled");
--> statement-breakpoint
ALTER TABLE "cup_settings" DROP CONSTRAINT IF EXISTS "cup_settings_ceremonial_dm_timelimit_chk";
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD CONSTRAINT "cup_settings_ceremonial_dm_timelimit_chk" CHECK ("ceremonial_dm_time_limit_min" >= 3 AND "ceremonial_dm_time_limit_min" <= 30);
--> statement-breakpoint
ALTER TABLE "cup_settings" DROP CONSTRAINT IF EXISTS "cup_settings_veto_mode_chk";
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD CONSTRAINT "cup_settings_veto_mode_chk" CHECK ("veto_mode" IN ('none', 'ban_first', 'pick_first'));
--> statement-breakpoint
ALTER TABLE "cup_settings" DROP CONSTRAINT IF EXISTS "cup_settings_veto_venue_chk";
--> statement-breakpoint
ALTER TABLE "cup_settings" ADD CONSTRAINT "cup_settings_veto_venue_chk" CHECK ("veto_venue" IN ('either', 'discord_only', 'ingame_only'));
--> statement-breakpoint
ALTER TABLE "cup_matches" DROP CONSTRAINT IF EXISTS "cup_matches_best_of_chk";
--> statement-breakpoint
ALTER TABLE "cup_matches" ADD CONSTRAINT "cup_matches_best_of_chk" CHECK ("best_of" IN (1, 3, 5, 7));
--> statement-breakpoint
ALTER TABLE "cup_matches" ADD COLUMN IF NOT EXISTS "player1_map_advantage" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "cup_matches" DROP CONSTRAINT IF EXISTS "cup_matches_player1_map_advantage_chk";
--> statement-breakpoint
ALTER TABLE "cup_matches" ADD CONSTRAINT "cup_matches_player1_map_advantage_chk" CHECK ("player1_map_advantage" IN (0, 1));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cup_ceremonial_dm" (
	"competition_id" integer PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"map_name" text NOT NULL,
	"time_limit_min" integer DEFAULT 10 NOT NULL,
	"server_id" integer,
	"match_id" integer,
	"manual_override" boolean DEFAULT false NOT NULL,
	"admin_note" text,
	"server_provisioned_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cup_ceremonial_dm_match_id_unique" UNIQUE("match_id"),
	CONSTRAINT "cup_ceremonial_dm_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_ceremonial_dm_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "cup_ceremonial_dm_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "cup_ceremonial_dm_status_chk" CHECK ("status" IN ('pending', 'provisioned', 'in_progress', 'completed', 'skipped')),
	CONSTRAINT "cup_ceremonial_dm_timelimit_chk" CHECK ("time_limit_min" >= 3 AND "time_limit_min" <= 30)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cup_ceremonial_dm_active_server_uidx" ON "cup_ceremonial_dm" USING btree ("server_id") WHERE "status" IN ('provisioned', 'in_progress') AND "server_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cup_ceremonial_dm_results" (
	"id" serial PRIMARY KEY NOT NULL,
	"competition_id" integer NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"placement" integer NOT NULL,
	"score" integer DEFAULT 0 NOT NULL,
	"frags" integer DEFAULT 0 NOT NULL,
	"deaths" integer DEFAULT 0 NOT NULL,
	"suicides" integer DEFAULT 0 NOT NULL,
	"damage_given" integer DEFAULT 0 NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cup_ceremonial_dm_results_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_ceremonial_dm_results_placement_chk" CHECK ("placement" >= 1),
	CONSTRAINT "cup_ceremonial_dm_results_deaths_chk" CHECK ("deaths" >= 0),
	CONSTRAINT "cup_ceremonial_dm_results_suicides_chk" CHECK ("suicides" >= 0),
	CONSTRAINT "cup_ceremonial_dm_results_damage_given_chk" CHECK ("damage_given" >= 0),
	CONSTRAINT "cup_ceremonial_dm_results_source_chk" CHECK ("source" IN ('auto_pulled', 'manual_linked', 'manual_score'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cup_ceremonial_dm_results_comp_steam_uidx" ON "cup_ceremonial_dm_results" USING btree ("competition_id","steam_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_ceremonial_dm_results_comp_placement_idx" ON "cup_ceremonial_dm_results" USING btree ("competition_id","placement");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cup_match_vetoes" (
	"cup_match_id" integer PRIMARY KEY NOT NULL,
	"competition_id" integer NOT NULL,
	"mode" text NOT NULL,
	"venue" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"pool_maps" text[] NOT NULL,
	"max_maps" integer NOT NULL,
	"coin_toss_winner_steam_id" varchar(20),
	"first_actor_steam_id" varchar(20),
	"second_actor_steam_id" varchar(20),
	"current_step_index" integer DEFAULT 0 NOT NULL,
	"steps_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"picked_maps" text[] DEFAULT '{}'::text[] NOT NULL,
	"banned_maps" text[] DEFAULT '{}'::text[] NOT NULL,
	"discord_channel_id" varchar(32),
	"discord_thread_id" varchar(32),
	"discord_message_id" varchar(32),
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cup_match_vetoes_cup_match_id_cup_matches_id_fk" FOREIGN KEY ("cup_match_id") REFERENCES "public"."cup_matches"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_match_vetoes_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "cup_match_vetoes_mode_chk" CHECK ("mode" IN ('ban_first', 'pick_first')),
	CONSTRAINT "cup_match_vetoes_venue_chk" CHECK ("venue" IS NULL OR "venue" IN ('discord', 'ingame', 'manual')),
	CONSTRAINT "cup_match_vetoes_status_chk" CHECK ("status" IN ('pending', 'in_progress', 'completed')),
	CONSTRAINT "cup_match_vetoes_max_maps_chk" CHECK ("max_maps" >= 1 AND "max_maps" <= 7),
	CONSTRAINT "cup_match_vetoes_current_step_chk" CHECK ("current_step_index" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_match_vetoes_comp_status_idx" ON "cup_match_vetoes" USING btree ("competition_id","status");
