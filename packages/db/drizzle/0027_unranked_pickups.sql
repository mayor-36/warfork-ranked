CREATE TABLE IF NOT EXISTS "pickup_community_servers" (
	"id" serial PRIMARY KEY NOT NULL,
	"gametype" text NOT NULL,
	"host" text NOT NULL,
	"udp_port" integer NOT NULL,
	"location_label" text NOT NULL,
	"password" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by_steam_id" varchar(20),
	"updated_by_steam_id" varchar(20),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pickup_community_servers_gametype_chk" CHECK ("gametype" IN ('unranked-duel', 'unranked-bomb')),
	CONSTRAINT "pickup_community_servers_port_chk" CHECK ("udp_port" BETWEEN 1024 AND 65535)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pickup_community_servers_mode_addr_uidx" ON "pickup_community_servers" USING btree ("gametype","host","udp_port");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pickup_community_servers_mode_active_sort_idx" ON "pickup_community_servers" USING btree ("gametype","is_active","sort_order");
--> statement-breakpoint
INSERT INTO "pickup_community_servers" ("gametype", "host", "udp_port", "location_label", "password", "sort_order", "is_active")
VALUES
	('unranked-bomb', '5.78.129.42', 44405, 'US West', 'itkpickup', 1, true),
	('unranked-bomb', '216.14.112.200', 44405, 'US Central', 'itkpickup', 2, true),
	('unranked-bomb', '5.161.254.251', 44405, 'US East', 'itkpickup', 3, true),
	('unranked-bomb', '192.155.95.81', 44400, 'US East', NULL, 4, true),
	('unranked-bomb', '23.92.20.245', 44400, 'US East', NULL, 5, true),
	('unranked-bomb', '188.245.187.0', 44405, 'EU', 'itkpickup', 6, true),
	('unranked-bomb', '5.223.52.165', 44405, 'SG', 'itkpickup', 7, true),
	('unranked-duel', '5.78.129.42', 44405, 'US West', 'itkpickup', 1, true),
	('unranked-duel', '216.14.112.200', 44405, 'US Central', 'itkpickup', 2, true),
	('unranked-duel', '5.161.254.251', 44405, 'US East', 'itkpickup', 3, true),
	('unranked-duel', '192.155.95.81', 44400, 'US East', NULL, 4, true),
	('unranked-duel', '23.92.20.245', 44400, 'US East', NULL, 5, true),
	('unranked-duel', '188.245.187.0', 44405, 'EU', 'itkpickup', 6, true),
	('unranked-duel', '5.223.52.165', 44405, 'SG', 'itkpickup', 7, true)
ON CONFLICT ("gametype", "host", "udp_port") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "discord_channel_configs"
  ADD COLUMN IF NOT EXISTS "allowed_gametypes" text[] DEFAULT ARRAY['duel']::text[] NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'discord_channel_configs_allowed_gametypes_nonempty_chk'
  ) THEN
    ALTER TABLE "discord_channel_configs"
      ADD CONSTRAINT "discord_channel_configs_allowed_gametypes_nonempty_chk"
      CHECK (cardinality("allowed_gametypes") >= 1);
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE "discord_server_configs"
  ADD COLUMN IF NOT EXISTS "unranked_duel_promote_role_id" varchar(32),
  ADD COLUMN IF NOT EXISTS "unranked_duel_promote_cooldown_sec" integer DEFAULT 900 NOT NULL,
  ADD COLUMN IF NOT EXISTS "unranked_duel_last_promoted_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "unranked_bomb_promote_role_id" varchar(32),
  ADD COLUMN IF NOT EXISTS "unranked_bomb_promote_cooldown_sec" integer DEFAULT 900 NOT NULL,
  ADD COLUMN IF NOT EXISTS "unranked_bomb_last_promoted_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "pickup_queue_entries"
  ALTER COLUMN "steam_id" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "discord_display_name" text;
--> statement-breakpoint
ALTER TABLE "pickup_match_players"
  ALTER COLUMN "steam_id" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "discord_display_name" text;
--> statement-breakpoint
ALTER TABLE "pickup_active_players"
  ALTER COLUMN "steam_id" DROP NOT NULL;
