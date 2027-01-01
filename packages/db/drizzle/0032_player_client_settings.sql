CREATE TABLE IF NOT EXISTS "player_client_settings" (
	"id" serial PRIMARY KEY NOT NULL,
	"server_id" integer NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"player_name_raw" text NOT NULL,
	"player_name_clean" text NOT NULL,
	"discord_id_cvar" text,
	"cvars_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fingerprint_hash" varchar(64) NOT NULL,
	"collected_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_client_settings_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_client_settings_steam_collected_idx" ON "player_client_settings" USING btree ("steam_id", "collected_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_client_settings_discord_id_cvar_idx" ON "player_client_settings" USING btree ("discord_id_cvar");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_client_settings_fingerprint_hash_idx" ON "player_client_settings" USING btree ("fingerprint_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_client_settings_collected_at_idx" ON "player_client_settings" USING btree ("collected_at" DESC);
