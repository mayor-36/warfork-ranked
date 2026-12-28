-- Migration 0031: Comprehensive Audit Security Hardening, RLS Completeness, Performance Indexes & Bot Unlink RPC
-- Idempotent forward migration.

CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint

-- 1. S6-08: Worker heartbeat timestamp for long-running admin jobs
ALTER TABLE "admin_jobs"
  ADD COLUMN IF NOT EXISTS "worker_heartbeat_at" timestamp with time zone;
--> statement-breakpoint

-- 2. S2-12: Align player_profiles_default_region_chk with dynamic region slug format
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'player_profiles_default_region_chk'
  ) THEN
    ALTER TABLE "player_profiles" DROP CONSTRAINT "player_profiles_default_region_chk";
  END IF;
  ALTER TABLE "player_profiles"
    ADD CONSTRAINT "player_profiles_default_region_chk"
    CHECK ("default_region" IS NULL OR "default_region" ~ '^[a-z0-9][a-z0-9-]{1,31}$');
END
$$;
--> statement-breakpoint

-- 3. S2-02: Ensure Row-Level Security is enabled in SQL migrations on all Phase 5 & Phase 6/6B RLS tables
ALTER TABLE "clip_permissions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "clips" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "clip_exports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "clip_render_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "competition_host_permissions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "competitions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "competition_admins" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "competition_discord_channels" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "competition_event_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cup_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cup_registrations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cup_matches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cup_match_games" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cup_vods" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cup_ceremonial_dm" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cup_ceremonial_dm_results" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cup_match_vetoes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

-- 4. S2-11, S4-11, S5-13, S6-03, S6-04: Performance & FK Indexes
CREATE INDEX IF NOT EXISTS "clips_pov_name_clean_trgm_idx"
  ON "clips" USING gin ("pov_name_clean" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "players_latest_name_raw_idx"
  ON "players" ("latest_name_raw");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "players_latest_name_lower_idx"
  ON "players" (lower(btrim("latest_name")));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_aliases_name_raw_idx"
  ON "player_aliases" ("name_raw");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_aliases_name_lower_idx"
  ON "player_aliases" (lower(btrim("name")));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "matches_gametype_public_ended_idx"
  ON "matches" ("gametype", "is_hidden", "ended_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "matches_gametype_region_public_ended_idx"
  ON "matches" ("gametype", "region", "is_hidden", "ended_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "matches_ranked_region_ended_idx"
  ON "matches" ("gametype", "region", "ended_at", "id")
  WHERE "is_ranked" = true AND "is_hidden" = false;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "matches_gametype_visible_started_idx"
  ON "matches" ("gametype", "is_hidden", "started_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "matches_pending_clips_idx"
  ON "matches" ("ended_at" ASC)
  WHERE "clips_processed_at" IS NULL AND "demo_r2_key" IS NOT NULL AND jsonb_array_length("clips") > 0;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "match_participants_bot_match_id_idx"
  ON "match_participants" ("match_id")
  WHERE "is_bot" = true;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_vods_comp_created_idx"
  ON "cup_vods" ("competition_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "discord_feed_deliveries_match_id_idx"
  ON "discord_feed_deliveries" ("match_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "admin_jobs_target_server_id_idx"
  ON "admin_jobs" ("target_server_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moderation_events_matched_rule_id_idx"
  ON "moderation_events" ("matched_rule_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clip_exports_preset_id_idx"
  ON "clip_exports" ("preset_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clip_render_jobs_preset_id_idx"
  ON "clip_render_jobs" ("preset_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_vods_preset_id_idx"
  ON "cup_vods" ("preset_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cup_matches_server_id_idx"
  ON "cup_matches" ("server_id");
--> statement-breakpoint

-- 5. S2-05: Atomic SECURITY DEFINER unlink by Discord user ID for warfork_bot
CREATE OR REPLACE FUNCTION public.bot_unlink_discord_by_discord_id(p_discord_user_id varchar)
RETURNS TABLE (
  status text,
  active_pickup_id integer,
  discord_user_id varchar,
  discord_username text,
  removed_queue_count integer,
  affected_scopes text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_discord_user_id varchar := btrim(p_discord_user_id);
  v_steam_id varchar;
BEGIN
  IF v_discord_user_id IS NULL OR v_discord_user_id = '' THEN
    RETURN QUERY SELECT
      'not_linked'::text,
      NULL::integer,
      NULL::varchar,
      NULL::text,
      0::integer,
      ARRAY[]::text[];
    RETURN;
  END IF;

  -- Serialize with Phase 4 pickup matchmaking lock (GLOBAL_MATCHMAKING_LOCK_KEY)
  PERFORM pg_advisory_xact_lock(-1038323170, -179430494);

  SELECT dl.steam_id
  INTO v_steam_id
  FROM public.discord_links dl
  WHERE dl.discord_user_id = v_discord_user_id
  FOR UPDATE;

  IF v_steam_id IS NULL THEN
    RETURN QUERY SELECT
      'not_linked'::text,
      NULL::integer,
      NULL::varchar,
      NULL::text,
      0::integer,
      ARRAY[]::text[];
    RETURN;
  END IF;

  RETURN QUERY SELECT * FROM public.admin_unlink_player_discord(v_steam_id);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.bot_unlink_discord_by_discord_id(varchar) FROM PUBLIC;
--> statement-breakpoint

-- 6. S2-08: Protect organizer-controlled cup_registrations columns from non-organizer player updates
CREATE OR REPLACE FUNCTION public.cup_registrations_guard_organizer_cols()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor text := NULLIF(current_setting('warfork.steam_id', true), '');
  v_is_organizer boolean := false;
BEGIN
  -- Only enforce when executing under a scoped player session (warfork.steam_id GUC set)
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.competitions c
    WHERE c.id = OLD.competition_id
      AND (
        c.created_by_steam_id = v_actor
        OR EXISTS (
          SELECT 1
          FROM public.competition_admins ca
          WHERE ca.competition_id = c.id
            AND ca.steam_id = v_actor
        )
      )
  ) INTO v_is_organizer;

  IF v_is_organizer THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'disqualified' THEN
    RAISE EXCEPTION 'Disqualified registrations cannot be modified by players';
  END IF;

  IF NEW.competition_id IS DISTINCT FROM OLD.competition_id
     OR NEW.steam_id IS DISTINCT FROM OLD.steam_id
     OR NEW.seed IS DISTINCT FROM OLD.seed
     OR NEW.seed_ordinal_snapshot IS DISTINCT FROM OLD.seed_ordinal_snapshot
     OR NEW.seed_rating_snapshot IS DISTINCT FROM OLD.seed_rating_snapshot
     OR NEW.seed_region_snapshot IS DISTINCT FROM OLD.seed_region_snapshot
     OR NEW.was_waitlisted IS DISTINCT FROM OLD.was_waitlisted
  THEN
    RAISE EXCEPTION 'Organizer-controlled registration columns cannot be modified by players';
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS cup_registrations_guard_organizer_cols_trg ON public.cup_registrations;
--> statement-breakpoint
CREATE TRIGGER cup_registrations_guard_organizer_cols_trg
  BEFORE UPDATE ON public.cup_registrations
  FOR EACH ROW
  EXECUTE FUNCTION public.cup_registrations_guard_organizer_cols();
