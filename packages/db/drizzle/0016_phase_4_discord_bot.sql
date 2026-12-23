CREATE TABLE IF NOT EXISTS "pickup_mappools" (
	"id" serial PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"gametype" text DEFAULT 'duel' NOT NULL,
	"map_slugs" text[] NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by_steam_id" varchar(20),
	"updated_by_steam_id" varchar(20),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pickup_mappools_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_mappools_gametype_active_idx" ON "pickup_mappools" USING btree ("gametype","is_active");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "discord_server_configs" (
	"discord_server_id" varchar(32) PRIMARY KEY NOT NULL,
	"default_scope" text DEFAULT 'global' NOT NULL,
	"default_region" text,
	"promote_role_id" varchar(32),
	"promote_cooldown_sec" integer DEFAULT 900 NOT NULL,
	"last_promoted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "discord_channel_configs" (
	"channel_id" varchar(32) PRIMARY KEY NOT NULL,
	"discord_server_id" varchar(32) NOT NULL,
	"mode" text DEFAULT 'pickup' NOT NULL,
	"queue_scope" text DEFAULT 'global' NOT NULL,
	"allowed_regions" text[],
	"text_commands_enabled" boolean DEFAULT false NOT NULL,
	"text_prefix" varchar(8) DEFAULT '!' NOT NULL,
	"shorthand_enabled" boolean DEFAULT true NOT NULL,
	"sticky_panel_enabled" boolean DEFAULT true NOT NULL,
	"sticky_message_id" varchar(32),
	"feed_regions" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "discord_channel_configs_server_idx" ON "discord_channel_configs" USING btree ("discord_server_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pickup_user_prefs" (
	"discord_user_id" varchar(32) PRIMARY KEY NOT NULL,
	"auto_ready" boolean DEFAULT false NOT NULL,
	"expire_minutes" integer DEFAULT 60 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pickup_queue_entries" (
	"id" serial PRIMARY KEY NOT NULL,
	"pool_scope" varchar(32) NOT NULL,
	"gametype" text DEFAULT 'duel' NOT NULL,
	"region" text NOT NULL,
	"mappool_slug" text,
	"discord_user_id" varchar(32) NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"origin_server_id" varchar(32) NOT NULL,
	"origin_channel_id" varchar(32) NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pickup_queue_entries_unique_member_uidx" ON "pickup_queue_entries" USING btree ("pool_scope","gametype","region",(COALESCE("mappool_slug", '')),"discord_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_queue_entries_user_idx" ON "pickup_queue_entries" USING btree ("discord_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_queue_entries_expires_idx" ON "pickup_queue_entries" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_queue_entries_bucket_idx" ON "pickup_queue_entries" USING btree ("pool_scope","gametype","region","mappool_slug");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pickup_matches" (
	"id" serial PRIMARY KEY NOT NULL,
	"pool_scope" varchar(32) NOT NULL,
	"gametype" text DEFAULT 'duel' NOT NULL,
	"team_count" integer DEFAULT 2 NOT NULL,
	"players_per_team" integer DEFAULT 1 NOT NULL,
	"region" text NOT NULL,
	"mappool_slug" text,
	"status" text NOT NULL,
	"picked_map_slug" text,
	"excluded_map_slugs" text[] DEFAULT '{}'::text[] NOT NULL,
	"reroll_count" integer DEFAULT 0 NOT NULL,
	"server_id" integer,
	"match_id" integer,
	"check_in_expires_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"cancel_reason" text,
	"origin_channels_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pickup_matches_match_id_unique" UNIQUE("match_id"),
	CONSTRAINT "pickup_matches_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "pickup_matches_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_matches_status_expires_idx" ON "pickup_matches" USING btree ("status","expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_matches_status_checkin_idx" ON "pickup_matches" USING btree ("status","check_in_expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_matches_status_server_idx" ON "pickup_matches" USING btree ("status","server_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_matches_status_region_idx" ON "pickup_matches" USING btree ("status","region");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pickup_match_players" (
	"pickup_match_id" integer NOT NULL,
	"discord_user_id" varchar(32) NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"team_index" integer NOT NULL,
	"is_ready" boolean DEFAULT false NOT NULL,
	"wants_reroll" boolean DEFAULT false NOT NULL,
	"wants_cancel" boolean DEFAULT false NOT NULL,
	"rating_before" integer,
	"is_provisional_before" boolean,
	"origin_server_id" varchar(32) NOT NULL,
	"origin_channel_id" varchar(32) NOT NULL,
	CONSTRAINT "pickup_match_players_pk" PRIMARY KEY("pickup_match_id","discord_user_id"),
	CONSTRAINT "pickup_match_players_pickup_match_id_pickup_matches_id_fk" FOREIGN KEY ("pickup_match_id") REFERENCES "public"."pickup_matches"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_match_players_steam_idx" ON "pickup_match_players" USING btree ("steam_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_match_players_discord_idx" ON "pickup_match_players" USING btree ("discord_user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "discord_feed_deliveries" (
	"channel_id" varchar(32) NOT NULL,
	"match_id" integer NOT NULL,
	"delivered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discord_feed_deliveries_pk" PRIMARY KEY("channel_id","match_id"),
	CONSTRAINT "discord_feed_deliveries_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action
);
