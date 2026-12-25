CREATE UNIQUE INDEX IF NOT EXISTS "rating_history_match_steam_scope_uidx" ON "rating_history" USING btree ("match_id", "steam_id", "gametype", "season_id", "region", "map_name");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "match_participants_match_team_uidx" ON "match_participants" USING btree ("match_id", "team_index");--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'matches_winner_team_chk') THEN
    ALTER TABLE "matches" ADD CONSTRAINT "matches_winner_team_chk" CHECK ("winner_team" IS NULL OR ("winner_team" >= 0 AND "winner_team" <= 16));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'matches_region_chk') THEN
    ALTER TABLE "matches" ADD CONSTRAINT "matches_region_chk" CHECK ("region" IN ('eu-west', 'eu-east', 'na-west', 'na-central', 'na-east'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'servers_region_chk') THEN
    ALTER TABLE "servers" ADD CONSTRAINT "servers_region_chk" CHECK ("region" IN ('eu-west', 'eu-east', 'na-west', 'na-central', 'na-east'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'player_ratings_region_chk') THEN
    ALTER TABLE "player_ratings" ADD CONSTRAINT "player_ratings_region_chk" CHECK ("region" IN ('eu-west', 'eu-east', 'na-west', 'na-central', 'na-east'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rating_history_region_chk') THEN
    ALTER TABLE "rating_history" ADD CONSTRAINT "rating_history_region_chk" CHECK ("region" IN ('eu-west', 'eu-east', 'na-west', 'na-central', 'na-east'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'players_steam_id_chk') THEN
    ALTER TABLE "players" ADD CONSTRAINT "players_steam_id_chk" CHECK ("steam_id" ~ '^7656119[0-9]{10}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'match_participants_steam_id_chk') THEN
    ALTER TABLE "match_participants" ADD CONSTRAINT "match_participants_steam_id_chk" CHECK ("steam_id" IS NULL OR "steam_id" ~ '^7656119[0-9]{10}$');
  END IF;
END
$$;
