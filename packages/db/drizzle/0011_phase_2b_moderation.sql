-- Phase 2b: Player Bans, Name Obscuring & Automated Slur Moderation

CREATE TABLE IF NOT EXISTS "player_bans" (
  "id" serial PRIMARY KEY NOT NULL,
  "steam_id" varchar(20) NOT NULL,
  "hide_profile" boolean DEFAULT false NOT NULL,
  "reason" text,
  "admin_note" text,
  "created_by_steam_id" varchar(20) NOT NULL,
  "expires_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "revoked_by_steam_id" varchar(20),
  "revoke_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "player_bans_steam_id_idx" ON "player_bans" USING btree ("steam_id");
CREATE INDEX IF NOT EXISTS "player_bans_expires_at_idx" ON "player_bans" USING btree ("expires_at");
CREATE INDEX IF NOT EXISTS "player_bans_active_lookup_idx" ON "player_bans" USING btree ("steam_id","revoked_at","expires_at");
CREATE UNIQUE INDEX IF NOT EXISTS "player_bans_unrevoked_steam_uidx" ON "player_bans" USING btree ("steam_id") WHERE "revoked_at" IS NULL;

CREATE TABLE IF NOT EXISTS "player_moderation" (
  "steam_id" varchar(20) PRIMARY KEY NOT NULL,
  "obscure_name" boolean DEFAULT false NOT NULL,
  "display_name_override" text,
  "note" text,
  "updated_by_steam_id" varchar(20) NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "slur_rules" (
  "id" serial PRIMARY KEY NOT NULL,
  "term" text NOT NULL,
  "normalized_term" text NOT NULL,
  "category" text DEFAULT 'custom' NOT NULL,
  "match_mode" text DEFAULT 'substring' NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "is_seeded" boolean DEFAULT false NOT NULL,
  "created_by_steam_id" varchar(20),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "slur_rules_normalized_mode_uidx" ON "slur_rules" USING btree ("normalized_term","match_mode");
CREATE INDEX IF NOT EXISTS "slur_rules_is_active_idx" ON "slur_rules" USING btree ("is_active");

CREATE TABLE IF NOT EXISTS "slur_allowlist" (
  "id" serial PRIMARY KEY NOT NULL,
  "term" text NOT NULL,
  "normalized_term" text NOT NULL,
  "note" text,
  "created_by_steam_id" varchar(20),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "slur_allowlist_normalized_term_uidx" ON "slur_allowlist" USING btree ("normalized_term");

CREATE TABLE IF NOT EXISTS "moderation_events" (
  "id" serial PRIMARY KEY NOT NULL,
  "server_id" integer NOT NULL REFERENCES "servers"("id") ON DELETE cascade,
  "event_type" text NOT NULL,
  "steam_id" varchar(20),
  "player_name_raw" text NOT NULL,
  "player_name_clean" text NOT NULL,
  "channel" text NOT NULL,
  "offending_text" text,
  "matched_rule_id" integer REFERENCES "slur_rules"("id") ON DELETE set null,
  "matched_term" text,
  "occurred_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "moderation_events_occurred_at_idx" ON "moderation_events" USING btree ("occurred_at" DESC);
CREATE INDEX IF NOT EXISTS "moderation_events_steam_occurred_idx" ON "moderation_events" USING btree ("steam_id","occurred_at" DESC);
CREATE INDEX IF NOT EXISTS "moderation_events_server_occurred_idx" ON "moderation_events" USING btree ("server_id","occurred_at" DESC);
