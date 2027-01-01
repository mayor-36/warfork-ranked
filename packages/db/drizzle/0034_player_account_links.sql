CREATE TABLE IF NOT EXISTS "player_account_links" (
	"alt_steam_id" varchar(20) PRIMARY KEY NOT NULL,
	"primary_steam_id" varchar(20) NOT NULL,
	"alt_last_name" text,
	"reason" text,
	"linked_by_steam_id" varchar(20) NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_account_links_primary_steam_id_players_steam_id_fk" FOREIGN KEY ("primary_steam_id") REFERENCES "public"."players"("steam_id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "player_account_links_alt_steam_id_chk" CHECK ("alt_steam_id" ~ '^[0-9]{17}$' AND ("alt_steam_id")::bigint >= 76561197960265729 AND ("alt_steam_id")::bigint <= 76561202255233023),
	CONSTRAINT "player_account_links_not_self_chk" CHECK ("alt_steam_id" <> "primary_steam_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_account_links_primary_steam_id_idx" ON "player_account_links" USING btree ("primary_steam_id");
