ALTER TABLE "pickup_matches" ADD COLUMN IF NOT EXISTS "result_delivered_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "pickup_matches"
SET "result_delivered_at" = COALESCE("completed_at", "updated_at", NOW())
WHERE "status" = 'completed' AND "result_delivered_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pickup_matches_active_server_uidx"
  ON "pickup_matches" USING btree ("server_id")
  WHERE "status" = 'active' AND "server_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "pickup_match_players" ADD COLUMN IF NOT EXISTS "queue_joined_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "pickup_match_players" ADD COLUMN IF NOT EXISTS "saved_queues_json" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pickup_active_players" (
	"discord_user_id" varchar(32) PRIMARY KEY NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"pickup_match_id" integer NOT NULL,
	CONSTRAINT "pickup_active_players_steam_id_unique" UNIQUE("steam_id"),
	CONSTRAINT "pickup_active_players_pickup_match_id_pickup_matches_id_fk" FOREIGN KEY ("pickup_match_id") REFERENCES "public"."pickup_matches"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_active_players_pickup_idx" ON "pickup_active_players" USING btree ("pickup_match_id");
--> statement-breakpoint
INSERT INTO "pickup_active_players" ("discord_user_id", "steam_id", "pickup_match_id")
SELECT pmp."discord_user_id", pmp."steam_id", pmp."pickup_match_id"
FROM "pickup_match_players" pmp
INNER JOIN "pickup_matches" pm ON pm."id" = pmp."pickup_match_id"
WHERE pm."status" IN ('check_in', 'active')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
ALTER TABLE "discord_feed_deliveries" ADD COLUMN IF NOT EXISTS "delivery_status" text DEFAULT 'delivered' NOT NULL;
--> statement-breakpoint
ALTER TABLE "discord_feed_deliveries" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL;
