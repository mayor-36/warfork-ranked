CREATE TABLE IF NOT EXISTS "player_profiles" (
	"steam_id" varchar(20) PRIMARY KEY NOT NULL,
	"country_code" varchar(2),
	"preferred_name_raw" text,
	"preferred_name_clean" text,
	"twitch_handle" text,
	"youtube_url" text,
	"default_region" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "match_review_flags" (
	"id" serial PRIMARY KEY NOT NULL,
	"match_id" integer NOT NULL,
	"reporter_steam_id" varchar(20) NOT NULL,
	"is_participant" boolean DEFAULT false NOT NULL,
	"reason" text NOT NULL,
	"details" text,
	"status" text DEFAULT 'open' NOT NULL,
	"resolved_by_steam_id" varchar(20),
	"resolution_note" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "match_review_flags_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "match_review_flags_match_reporter_uidx" ON "match_review_flags" USING btree ("match_id","reporter_steam_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "match_review_flags_status_created_idx" ON "match_review_flags" USING btree ("status","created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "match_review_flags_reporter_created_idx" ON "match_review_flags" USING btree ("reporter_steam_id","created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "match_review_flags_match_id_idx" ON "match_review_flags" USING btree ("match_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "discord_link_tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"consumed_by_discord_id" varchar(32),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discord_link_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "discord_link_tokens_steam_created_idx" ON "discord_link_tokens" USING btree ("steam_id","created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "discord_link_tokens_expires_at_idx" ON "discord_link_tokens" USING btree ("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "discord_links" (
	"steam_id" varchar(20) PRIMARY KEY NOT NULL,
	"discord_user_id" varchar(32) NOT NULL,
	"discord_username" text,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discord_links_discord_user_id_unique" UNIQUE("discord_user_id")
);
