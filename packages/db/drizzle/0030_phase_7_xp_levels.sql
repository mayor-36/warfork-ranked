CREATE TABLE IF NOT EXISTS "player_xp" (
	"steam_id" varchar(20) PRIMARY KEY NOT NULL,
	"total_xp" bigint DEFAULT 0 NOT NULL,
	"level" integer DEFAULT 1 NOT NULL,
	"matches_xp_count" integer DEFAULT 0 NOT NULL,
	"category_totals_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_xp_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_xp_steam_id_players_steam_id_fk" FOREIGN KEY ("steam_id") REFERENCES "public"."players"("steam_id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "player_xp_total_xp_nonneg_chk" CHECK ("total_xp" >= 0),
	CONSTRAINT "player_xp_level_min_chk" CHECK ("level" >= 1),
	CONSTRAINT "player_xp_matches_count_nonneg_chk" CHECK ("matches_xp_count" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_xp_leaderboard_idx" ON "player_xp" USING btree ("total_xp" DESC, "last_xp_at" ASC, "steam_id" ASC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "xp_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"steam_id" varchar(20) NOT NULL,
	"source_type" text NOT NULL,
	"event_key" text NOT NULL,
	"match_id" integer,
	"competition_id" integer,
	"achievement_id" text,
	"xp_amount" integer NOT NULL,
	"level_before" integer NOT NULL,
	"level_after" integer NOT NULL,
	"total_xp_after" bigint NOT NULL,
	"breakdown_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"awarded_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "xp_events_steam_id_players_steam_id_fk" FOREIGN KEY ("steam_id") REFERENCES "public"."players"("steam_id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "xp_events_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "xp_events_competition_id_competitions_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."competitions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "xp_events_source_type_chk" CHECK ("source_type" IN ('match', 'achievement', 'cup')),
	CONSTRAINT "xp_events_amount_pos_chk" CHECK ("xp_amount" > 0),
	CONSTRAINT "xp_events_level_before_min_chk" CHECK ("level_before" >= 1),
	CONSTRAINT "xp_events_level_after_min_chk" CHECK ("level_after" >= 1),
	CONSTRAINT "xp_events_total_after_nonneg_chk" CHECK ("total_xp_after" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "xp_events_steam_event_key_uidx" ON "xp_events" USING btree ("steam_id", "event_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "xp_events_steam_awarded_idx" ON "xp_events" USING btree ("steam_id", "awarded_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "xp_events_match_id_idx" ON "xp_events" USING btree ("match_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "xp_events_competition_id_idx" ON "xp_events" USING btree ("competition_id");
