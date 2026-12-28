ALTER TABLE "players"
  ADD COLUMN IF NOT EXISTS "steam_avatar_hash" varchar(40);
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'players_steam_avatar_hash_chk'
  ) THEN
    ALTER TABLE "players"
      ADD CONSTRAINT "players_steam_avatar_hash_chk"
      CHECK ("steam_avatar_hash" IS NULL OR "steam_avatar_hash" ~ '^[0-9a-f]{40}$');
  END IF;
END
$$;
