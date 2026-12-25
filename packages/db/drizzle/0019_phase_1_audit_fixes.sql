ALTER TABLE "matches" DROP CONSTRAINT IF EXISTS "matches_match_uuid_unique";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "matches_server_id_match_uuid_uidx" ON "matches" USING btree ("server_id", "match_uuid");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "matches_match_uuid_idx" ON "matches" USING btree ("match_uuid");--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "players_latest_name_trgm_idx" ON "players" USING gin ("latest_name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "players_steam_id_trgm_idx" ON "players" USING gin ("steam_id" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_profiles_preferred_name_clean_trgm_idx" ON "player_profiles" USING gin ("preferred_name_clean" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_aliases_name_trgm_idx" ON "player_aliases" USING gin ("name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "match_participants_name_clean_trgm_idx" ON "match_participants" USING gin ("name_clean" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "match_participants_steam_id_trgm_idx" ON "match_participants" USING gin ("steam_id" gin_trgm_ops);
