UPDATE "servers" SET "region" = 'eu-west' WHERE lower(trim("region")) = 'eu';--> statement-breakpoint
DROP INDEX IF EXISTS "player_ratings_leaderboard_idx";--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "player_ratings" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "rating_history" ADD COLUMN "region" text;--> statement-breakpoint
UPDATE "matches" m
SET "region" = COALESCE(
	(SELECT s."region" FROM "servers" s WHERE s."id" = m."server_id"),
	'eu-west'
)
WHERE m."region" IS NULL;--> statement-breakpoint
UPDATE "rating_history" rh
SET "region" = COALESCE(
	(SELECT m."region" FROM "matches" m WHERE m."id" = rh."match_id"),
	'eu-west'
)
WHERE rh."region" IS NULL;--> statement-breakpoint
UPDATE "player_ratings" pr
SET "region" = COALESCE(
	(
		SELECT rh."region"
		FROM "rating_history" rh
		WHERE rh."steam_id" = pr."steam_id"
			AND rh."gametype" = pr."gametype"
			AND rh."season_id" = pr."season_id"
		ORDER BY rh."recorded_at" DESC, rh."id" DESC
		LIMIT 1
	),
	'eu-west'
)
WHERE pr."region" IS NULL;--> statement-breakpoint
ALTER TABLE "matches" ALTER COLUMN "region" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "player_ratings" ALTER COLUMN "region" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "rating_history" ALTER COLUMN "region" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "player_ratings" DROP CONSTRAINT "player_ratings_pk";--> statement-breakpoint
ALTER TABLE "player_ratings" ADD CONSTRAINT "player_ratings_pk" PRIMARY KEY("steam_id","gametype","season_id","region");--> statement-breakpoint
CREATE INDEX "matches_region_idx" ON "matches" USING btree ("region");--> statement-breakpoint
CREATE INDEX "rating_history_player_region_idx" ON "rating_history" USING btree ("steam_id","gametype","season_id","region","recorded_at");--> statement-breakpoint
CREATE INDEX "rating_history_match_region_idx" ON "rating_history" USING btree ("match_id","region");--> statement-breakpoint
CREATE INDEX "player_ratings_leaderboard_idx" ON "player_ratings" USING btree ("gametype","season_id","region","is_provisional","display_rating" DESC NULLS LAST);
