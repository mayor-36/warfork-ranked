ALTER TABLE "servers"
  ADD COLUMN IF NOT EXISTS "installed_maps" text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS "installed_maps_synced_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "cup_settings"
  ADD COLUMN IF NOT EXISTS "ceremonial_dm_min_players_gt" integer;
--> statement-breakpoint
ALTER TABLE "cup_settings"
  DROP CONSTRAINT IF EXISTS "cup_settings_ceremonial_dm_min_players_gt_chk",
  ADD CONSTRAINT "cup_settings_ceremonial_dm_min_players_gt_chk"
    CHECK ("ceremonial_dm_min_players_gt" IS NULL OR ("ceremonial_dm_min_players_gt" >= 1 AND "ceremonial_dm_min_players_gt" <= 127));
--> statement-breakpoint
ALTER TABLE "cup_settings"
  DROP CONSTRAINT IF EXISTS "cup_settings_ceremonial_dm_threshold_enabled_chk",
  ADD CONSTRAINT "cup_settings_ceremonial_dm_threshold_enabled_chk"
    CHECK ("ceremonial_dm_min_players_gt" IS NULL OR "ceremonial_dm_enabled");
