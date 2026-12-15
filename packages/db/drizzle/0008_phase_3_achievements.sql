ALTER TABLE "players" ADD COLUMN IF NOT EXISTS "featured_achievement_id" text;--> statement-breakpoint
ALTER TABLE "match_participants" ADD COLUMN IF NOT EXISTS "highlights_json" jsonb;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "player_achievements" (
	"steam_id" varchar(20) NOT NULL,
	"achievement_id" text NOT NULL,
	"match_id" integer,
	"unlocked_at" timestamp with time zone NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"context_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "player_achievements_pk" PRIMARY KEY("steam_id","achievement_id"),
	CONSTRAINT "player_achievements_steam_id_players_steam_id_fk" FOREIGN KEY ("steam_id") REFERENCES "public"."players"("steam_id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "player_achievements_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE set null ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_achievements_match_id_idx" ON "player_achievements" USING btree ("match_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_achievements_achievement_id_idx" ON "player_achievements" USING btree ("achievement_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_achievements_steam_unlocked_idx" ON "player_achievements" USING btree ("steam_id","unlocked_at");