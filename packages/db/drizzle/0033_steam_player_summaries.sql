CREATE TABLE IF NOT EXISTS "steam_player_summaries" (
	"steam_id" varchar(20) PRIMARY KEY NOT NULL,
	"persona_name" text,
	"country_code" varchar(2),
	"steam_avatar_hash" varchar(40),
	"synced_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "steam_player_summaries_steam_id_chk" CHECK ("steam_id" ~ '^[0-9]{17}$' AND ("steam_id")::bigint >= 76561197960265729 AND ("steam_id")::bigint <= 76561202255233023),
	CONSTRAINT "steam_player_summaries_country_code_chk" CHECK ("country_code" IS NULL OR "country_code" ~ '^[A-Z]{2}$'),
	CONSTRAINT "steam_player_summaries_avatar_hash_chk" CHECK ("steam_avatar_hash" IS NULL OR "steam_avatar_hash" ~ '^[0-9a-f]{40}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "steam_player_summaries_synced_at_idx" ON "steam_player_summaries" USING btree ("synced_at");
