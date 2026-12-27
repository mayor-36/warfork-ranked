DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'discord_channel_configs_allowed_gametypes_valid_chk'
  ) THEN
    ALTER TABLE "discord_channel_configs"
      ADD CONSTRAINT "discord_channel_configs_allowed_gametypes_valid_chk"
      CHECK ("allowed_gametypes" <@ ARRAY['duel', 'unranked-duel', 'unranked-bomb']::text[]);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'discord_server_configs_unranked_cooldown_chk'
  ) THEN
    ALTER TABLE "discord_server_configs"
      ADD CONSTRAINT "discord_server_configs_unranked_cooldown_chk"
      CHECK (
        "unranked_duel_promote_cooldown_sec" BETWEEN 300 AND 3600
        AND "unranked_bomb_promote_cooldown_sec" BETWEEN 300 AND 3600
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pickup_community_servers_sort_order_chk'
  ) THEN
    ALTER TABLE "pickup_community_servers"
      ADD CONSTRAINT "pickup_community_servers_sort_order_chk"
      CHECK ("sort_order" BETWEEN 0 AND 999);
  END IF;
END
$$;
