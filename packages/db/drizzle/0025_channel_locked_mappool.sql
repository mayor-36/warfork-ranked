ALTER TABLE "discord_channel_configs"
  ADD COLUMN IF NOT EXISTS "locked_mappool" text;
