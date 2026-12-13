DROP INDEX "player_ratings_leaderboard_idx";--> statement-breakpoint
DROP INDEX "rating_history_player_region_idx";--> statement-breakpoint
DROP INDEX "rating_history_match_region_idx";--> statement-breakpoint
ALTER TABLE "player_ratings" ADD COLUMN "map_name" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "rating_history" ADD COLUMN "map_name" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
CREATE INDEX "player_ratings_leaderboard_idx" ON "player_ratings" USING btree ("gametype","season_id","region","map_name","is_provisional","display_rating" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "rating_history_player_region_idx" ON "rating_history" USING btree ("steam_id","gametype","season_id","region","map_name","recorded_at");--> statement-breakpoint
CREATE INDEX "rating_history_match_region_idx" ON "rating_history" USING btree ("match_id","region","map_name");--> statement-breakpoint
ALTER TABLE "player_ratings" DROP CONSTRAINT "player_ratings_pk";
--> statement-breakpoint
ALTER TABLE "player_ratings" ADD CONSTRAINT "player_ratings_pk" PRIMARY KEY("steam_id","gametype","season_id","region","map_name");--> statement-breakpoint
UPDATE "maps" SET "display_name" = lower("display_name") WHERE "display_name" <> lower("display_name");