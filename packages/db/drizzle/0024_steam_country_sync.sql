ALTER TABLE "players"
  ADD COLUMN IF NOT EXISTS "steam_country_synced_at" timestamp with time zone;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'players_country_code_chk'
  ) THEN
    ALTER TABLE "players"
      ADD CONSTRAINT "players_country_code_chk"
      CHECK ("country_code" IS NULL OR "country_code" ~ '^[A-Z]{2}$');
  END IF;
END
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "players_steam_country_synced_at_idx"
  ON "players" ("steam_country_synced_at");
--> statement-breakpoint
ALTER TABLE "player_profiles"
  ADD COLUMN IF NOT EXISTS "country_code_overridden" boolean DEFAULT false NOT NULL;
