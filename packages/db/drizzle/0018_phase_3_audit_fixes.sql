ALTER TABLE "player_moderation" ADD COLUMN IF NOT EXISTS "lock_socials" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "player_moderation" ADD COLUMN IF NOT EXISTS "lock_profile" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'match_review_flags_reason_chk'
  ) THEN
    ALTER TABLE "match_review_flags"
      ADD CONSTRAINT "match_review_flags_reason_chk"
      CHECK ("reason" IN ('suspected_cheating', 'win_trading', 'bugged_match', 'abusive_behavior', 'other'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'match_review_flags_status_chk'
  ) THEN
    ALTER TABLE "match_review_flags"
      ADD CONSTRAINT "match_review_flags_status_chk"
      CHECK ("status" IN ('open', 'resolved', 'dismissed'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'player_profiles_country_code_chk'
  ) THEN
    ALTER TABLE "player_profiles"
      ADD CONSTRAINT "player_profiles_country_code_chk"
      CHECK ("country_code" IS NULL OR "country_code" ~ '^[A-Z]{2}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'player_profiles_default_region_chk'
  ) THEN
    ALTER TABLE "player_profiles"
      ADD CONSTRAINT "player_profiles_default_region_chk"
      CHECK ("default_region" IS NULL OR "default_region" IN ('eu-west', 'eu-east', 'na-west', 'na-central', 'na-east'));
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE "player_profiles" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "match_review_flags" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "discord_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "discord_link_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.admin_unlink_player_discord(p_steam_id varchar)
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
  v_steam_id varchar := btrim(p_steam_id);
  v_discord_user_id varchar;
  v_discord_username text;
  v_active_pickup_id integer;
  v_removed_queue_count integer := 0;
  v_affected_scopes text[] := ARRAY[]::text[];
BEGIN
  IF v_steam_id IS NULL OR v_steam_id = '' THEN
    RAISE EXCEPTION 'steam_id is required';
  END IF;

  -- Serialize with Phase 4 pickup matchmaking lock (GLOBAL_MATCHMAKING_LOCK_KEY)
  PERFORM pg_advisory_xact_lock(-1038323170, -179430494);

  SELECT dl.discord_user_id, dl.discord_username
  INTO v_discord_user_id, v_discord_username
  FROM public.discord_links dl
  WHERE dl.steam_id = v_steam_id
  FOR UPDATE;

  IF to_regclass('public.pickup_active_players') IS NOT NULL THEN
    SELECT pap.pickup_match_id
    INTO v_active_pickup_id
    FROM public.pickup_active_players pap
    WHERE pap.steam_id = v_steam_id
       OR (v_discord_user_id IS NOT NULL AND pap.discord_user_id = v_discord_user_id)
    LIMIT 1;
  END IF;

  IF v_active_pickup_id IS NULL AND to_regclass('public.pickup_match_players') IS NOT NULL AND to_regclass('public.pickup_matches') IS NOT NULL THEN
    SELECT pmp.pickup_match_id
    INTO v_active_pickup_id
    FROM public.pickup_match_players pmp
    INNER JOIN public.pickup_matches pm ON pm.id = pmp.pickup_match_id
    WHERE pm.status IN ('check_in', 'active')
      AND (
        pmp.steam_id = v_steam_id
        OR (v_discord_user_id IS NOT NULL AND pmp.discord_user_id = v_discord_user_id)
      )
    LIMIT 1;
  END IF;

  IF v_active_pickup_id IS NOT NULL THEN
    RETURN QUERY SELECT
      'in_active_pickup'::text,
      v_active_pickup_id,
      v_discord_user_id,
      v_discord_username,
      0::integer,
      ARRAY[]::text[];
    RETURN;
  END IF;

  IF to_regclass('public.pickup_queue_entries') IS NOT NULL THEN
    WITH deleted_q AS (
      DELETE FROM public.pickup_queue_entries pqe
      WHERE pqe.steam_id = v_steam_id
         OR (v_discord_user_id IS NOT NULL AND pqe.discord_user_id = v_discord_user_id)
      RETURNING pqe.pool_scope
    )
    SELECT count(*)::integer, COALESCE(array_agg(DISTINCT pool_scope), ARRAY[]::text[])
    INTO v_removed_queue_count, v_affected_scopes
    FROM deleted_q;
  END IF;

  DELETE FROM public.discord_links
  WHERE public.discord_links.steam_id = v_steam_id;

  DELETE FROM public.discord_link_tokens
  WHERE public.discord_link_tokens.steam_id = v_steam_id
    AND public.discord_link_tokens.consumed_at IS NULL;

  IF COALESCE(array_length(v_affected_scopes, 1), 0) > 0 THEN
    PERFORM pg_notify(
      'warfork_pickup_queue_changed',
      json_build_object('scopes', v_affected_scopes)::text
    );
  END IF;

  RETURN QUERY SELECT
    CASE WHEN v_discord_user_id IS NOT NULL THEN 'unlinked'::text ELSE 'not_linked'::text END,
    NULL::integer,
    v_discord_user_id,
    v_discord_username,
    COALESCE(v_removed_queue_count, 0),
    COALESCE(v_affected_scopes, ARRAY[]::text[]);
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.player_unlink_own_discord()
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
  v_steam_id varchar := NULLIF(current_setting('warfork.steam_id', true), '');
BEGIN
  IF v_steam_id IS NULL THEN
    RAISE EXCEPTION 'warfork.steam_id session setting is required';
  END IF;

  RETURN QUERY SELECT * FROM public.admin_unlink_player_discord(v_steam_id);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.admin_unlink_player_discord(varchar) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.player_unlink_own_discord() FROM PUBLIC;
