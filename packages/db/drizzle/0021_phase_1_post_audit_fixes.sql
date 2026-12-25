DROP INDEX IF EXISTS "match_participants_match_team_uidx";--> statement-breakpoint
ALTER TABLE "players" DROP CONSTRAINT IF EXISTS "players_steam_id_chk";--> statement-breakpoint
ALTER TABLE "players" ADD CONSTRAINT "players_steam_id_chk" CHECK ("steam_id" ~ '^[0-9]{17}$' AND ("steam_id")::bigint >= 76561197960265729 AND ("steam_id")::bigint <= 76561202255233023);--> statement-breakpoint
ALTER TABLE "match_participants" DROP CONSTRAINT IF EXISTS "match_participants_steam_id_chk";--> statement-breakpoint
ALTER TABLE "match_participants" ADD CONSTRAINT "match_participants_steam_id_chk" CHECK ("steam_id" IS NULL OR ("steam_id" ~ '^[0-9]{17}$' AND ("steam_id")::bigint >= 76561197960265729 AND ("steam_id")::bigint <= 76561202255233023));--> statement-breakpoint
ALTER TABLE "matches" DROP CONSTRAINT IF EXISTS "matches_region_chk";--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_region_chk" CHECK ("region" ~ '^[a-z0-9][a-z0-9-]{1,31}$');--> statement-breakpoint
ALTER TABLE "servers" DROP CONSTRAINT IF EXISTS "servers_region_chk";--> statement-breakpoint
ALTER TABLE "servers" ADD CONSTRAINT "servers_region_chk" CHECK ("region" ~ '^[a-z0-9][a-z0-9-]{1,31}$');--> statement-breakpoint
ALTER TABLE "player_ratings" DROP CONSTRAINT IF EXISTS "player_ratings_region_chk";--> statement-breakpoint
ALTER TABLE "player_ratings" ADD CONSTRAINT "player_ratings_region_chk" CHECK ("region" ~ '^[a-z0-9][a-z0-9-]{1,31}$');--> statement-breakpoint
ALTER TABLE "rating_history" DROP CONSTRAINT IF EXISTS "rating_history_region_chk";--> statement-breakpoint
ALTER TABLE "rating_history" ADD CONSTRAINT "rating_history_region_chk" CHECK ("region" ~ '^[a-z0-9][a-z0-9-]{1,31}$');
