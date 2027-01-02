import type { PoolClient } from "pg";
import { createPool } from "./client.js";
import { validatePgRoleName } from "./ensureReadOnlyRole.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";

export const DEFAULT_PLAYER_DB_USER = "warfork_player";

export interface EnsurePlayerRoleOptions {
  databaseUrl?: string;
  playerUser?: string;
  playerPassword?: string;
}

export interface EnsurePlayerRoleResult {
  status: "skipped" | "configured";
  role: string;
}

/**
 * Idempotently provisions a dedicated least-privilege write PostgreSQL role
 * (`warfork_player`) used exclusively for Steam player sessions and player
 * clip actions in `apps/web`.
 *
 * Grants `SELECT` on public tables (revoking `admin_*` and `moderation_events`)
 * plus `SELECT, INSERT, UPDATE, DELETE` strictly on `player_sessions`, `clips`,
 * `clip_exports`, and `clip_render_jobs` (and their sequences).
 * Skips cleanly when `POSTGRES_PLAYER_PASSWORD` is unset (e.g. local dev).
 */
export async function ensurePlayerWebRole(
  options: EnsurePlayerRoleOptions = {},
): Promise<EnsurePlayerRoleResult> {
  loadWorkspaceEnv();

  const role = validatePgRoleName(
    options.playerUser ??
      process.env.POSTGRES_PLAYER_USER ??
      DEFAULT_PLAYER_DB_USER,
  );
  const password = (
    options.playerPassword ??
    process.env.POSTGRES_PLAYER_PASSWORD ??
    ""
  ).trim();

  if (password.length === 0) {
    console.log(
      `[db] POSTGRES_PLAYER_PASSWORD is not set; skipping player role "${role}" provisioning.`,
    );
    return { status: "skipped", role };
  }

  const pool = createPool(options.databaseUrl, { statement_timeout: 30_000 });
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('warfork.pl_user', $1, true), set_config('warfork.pl_pass', $2, true)",
      [role, password],
    );

    await client.query(`
      DO $$
      DECLARE
        v_user text := current_setting('warfork.pl_user');
        v_pass text := current_setting('warfork.pl_pass');
        v_db   text := current_database();
        tbl    text;
        seq    text;
        col_list text;
      BEGIN
        IF v_user = current_user THEN
          RAISE EXCEPTION 'Refusing to alter current_user role %', v_user;
        END IF;

        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_user) THEN
          EXECUTE format(
            'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD %L',
            v_user,
            v_pass
          );
        ELSE
          EXECUTE format(
            'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD %L',
            v_user,
            v_pass
          );
        END IF;

        REVOKE CREATE ON SCHEMA public FROM PUBLIC;
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', v_db, v_user);
        EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_user);
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', v_user);
        EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', v_user);
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
          v_user
        );

        -- Explicit allowlist of public read-only tables (new tables remain unreadable by default)
        FOREACH tbl IN ARRAY ARRAY[
          'players',
          'player_aliases',
          'match_participants',
          'player_ratings',
          'rating_history',
          'maps',
          'live_server_snapshots',
          'player_achievements',
          'slur_rules',
          'slur_allowlist',
          'clip_render_presets',
          'clip_hud_assets',
          'pickup_mappools',
          'steam_player_summaries'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', tbl, v_user);
          END IF;
        END LOOP;

        -- Explicit defense-in-depth revocation of community server passwords and staff-only telemetry
        IF to_regclass('public.pickup_community_servers') IS NOT NULL THEN
          EXECUTE format(
            'REVOKE ALL ON TABLE public.pickup_community_servers FROM %I',
            v_user
          );
        END IF;
        IF to_regclass('public.player_client_settings') IS NOT NULL THEN
          EXECUTE format(
            'REVOKE ALL ON TABLE public.player_client_settings FROM %I',
            v_user
          );
        END IF;

        -- Column-level SELECT restrictions matching warfork_web (exclude staff-only & secret columns)
        IF to_regclass('public.servers') IS NOT NULL THEN
          EXECUTE format('REVOKE SELECT ON TABLE public.servers FROM %I', v_user);
          SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
          INTO col_list
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'servers'
            AND NOT (column_name = ANY(ARRAY[
              'rcon_password_enc',
              'api_token_hash',
              'rcon_host',
              'sftp_enabled',
              'sftp_port',
              'sftp_username',
              'sftp_base_path',
              'sftp_host_key_fingerprint'
            ]));
          IF col_list IS NOT NULL THEN
            EXECUTE format('GRANT SELECT (%s) ON TABLE public.servers TO %I', col_list, v_user);
          END IF;
        END IF;

        IF to_regclass('public.player_bans') IS NOT NULL THEN
          EXECUTE format('REVOKE SELECT ON TABLE public.player_bans FROM %I', v_user);
          SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
          INTO col_list
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'player_bans'
            AND NOT (column_name = ANY(ARRAY[
              'reason',
              'admin_note',
              'created_by_steam_id',
              'revoked_by_steam_id',
              'revoke_reason'
            ]));
          IF col_list IS NOT NULL THEN
            EXECUTE format('GRANT SELECT (%s) ON TABLE public.player_bans TO %I', col_list, v_user);
          END IF;
        END IF;

        IF to_regclass('public.player_moderation') IS NOT NULL THEN
          EXECUTE format('REVOKE SELECT ON TABLE public.player_moderation FROM %I', v_user);
          SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
          INTO col_list
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'player_moderation'
            AND NOT (column_name = ANY(ARRAY[
              'note',
              'updated_by_steam_id'
            ]));
          IF col_list IS NOT NULL THEN
            EXECUTE format('GRANT SELECT (%s) ON TABLE public.player_moderation TO %I', col_list, v_user);
          END IF;
        END IF;

        IF to_regclass('public.matches') IS NOT NULL THEN
          EXECUTE format('REVOKE SELECT ON TABLE public.matches FROM %I', v_user);
          SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
          INTO col_list
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'matches'
            AND NOT (column_name = ANY(ARRAY[
              'admin_note',
              'raw_json'
            ]));
          IF col_list IS NOT NULL THEN
            EXECUTE format('GRANT SELECT (%s) ON TABLE public.matches TO %I', col_list, v_user);
          END IF;
        END IF;

        IF to_regclass('public.player_account_links') IS NOT NULL THEN
          EXECUTE format('REVOKE SELECT ON TABLE public.player_account_links FROM %I', v_user);
          SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
          INTO col_list
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'player_account_links'
            AND NOT (column_name = ANY(ARRAY[
              'reason',
              'linked_by_steam_id'
            ]));
          IF col_list IS NOT NULL THEN
            EXECUTE format('GRANT SELECT (%s) ON TABLE public.player_account_links TO %I', col_list, v_user);
          END IF;
        END IF;

        -- Scoped write grants strictly for Steam player sessions & clip actions
        IF to_regclass('public.player_sessions') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.player_sessions TO %I',
            v_user
          );
        END IF;

        -- Players may read only their own clip permissions row
        IF to_regclass('public.clip_permissions') IS NOT NULL THEN
          EXECUTE format('GRANT SELECT ON TABLE public.clip_permissions TO %I', v_user);
          EXECUTE 'ALTER TABLE public.clip_permissions ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS clip_permissions_player_select ON public.clip_permissions';
          EXECUTE format(
            'CREATE POLICY clip_permissions_player_select ON public.clip_permissions FOR SELECT TO %I USING (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
        END IF;

        -- Players never insert clips; UPDATE is column-scoped and DELETE is RLS-restricted to creator/POV
        IF to_regclass('public.clips') IS NOT NULL THEN
          EXECUTE format('GRANT SELECT, DELETE ON TABLE public.clips TO %I', v_user);
          EXECUTE format(
            'GRANT UPDATE (start_sec, end_sec, preview_status, last_error, is_hidden, hidden_by_steam_id, hidden_at, updated_at) ON TABLE public.clips TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.clips ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS clips_player_select ON public.clips';
          EXECUTE 'DROP POLICY IF EXISTS clips_player_update ON public.clips';
          EXECUTE 'DROP POLICY IF EXISTS clips_player_delete ON public.clips';
          EXECUTE format(
            'CREATE POLICY clips_player_select ON public.clips FOR SELECT TO %I USING (true)',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY clips_player_update ON public.clips FOR UPDATE TO %I USING (creator_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR pov_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')) WITH CHECK (creator_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR pov_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY clips_player_delete ON public.clips FOR DELETE TO %I USING (creator_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR pov_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
        END IF;

        -- Players can read and request only their own clip exports
        IF to_regclass('public.clip_exports') IS NOT NULL THEN
          EXECUTE format('GRANT SELECT, INSERT ON TABLE public.clip_exports TO %I', v_user);
          EXECUTE 'ALTER TABLE public.clip_exports ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS clip_exports_player_select ON public.clip_exports';
          EXECUTE 'DROP POLICY IF EXISTS clip_exports_player_insert ON public.clip_exports';
          EXECUTE format(
            'CREATE POLICY clip_exports_player_select ON public.clip_exports FOR SELECT TO %I USING (requested_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY clip_exports_player_insert ON public.clip_exports FOR INSERT TO %I WITH CHECK (requested_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
        END IF;

        -- Players can read public preview or own export jobs, insert own jobs, and update/cancel queued public_preview jobs on their own clips
        IF to_regclass('public.clip_render_jobs') IS NOT NULL THEN
          EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.clip_render_jobs TO %I', v_user);
          EXECUTE 'ALTER TABLE public.clip_render_jobs ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS clip_render_jobs_player_select ON public.clip_render_jobs';
          EXECUTE 'DROP POLICY IF EXISTS clip_render_jobs_player_insert ON public.clip_render_jobs';
          EXECUTE 'DROP POLICY IF EXISTS clip_render_jobs_player_update ON public.clip_render_jobs';
          EXECUTE format(
            'CREATE POLICY clip_render_jobs_player_select ON public.clip_render_jobs FOR SELECT TO %I USING (job_kind = ''public_preview'' OR requested_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY clip_render_jobs_player_insert ON public.clip_render_jobs FOR INSERT TO %I WITH CHECK (requested_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') AND (job_kind = ''high_quality_export'' OR (job_kind = ''public_preview'' AND EXISTS (SELECT 1 FROM public.clips c WHERE c.id = clip_render_jobs.clip_id AND (c.creator_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR c.pov_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))))))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY clip_render_jobs_player_update ON public.clip_render_jobs FOR UPDATE TO %I USING (job_kind = ''public_preview'' AND status = ''queued'' AND EXISTS (SELECT 1 FROM public.clips c WHERE c.id = clip_render_jobs.clip_id AND (c.creator_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR c.pov_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))) WITH CHECK (job_kind = ''public_preview'' AND status IN (''queued'', ''cancelled'') AND EXISTS (SELECT 1 FROM public.clips c WHERE c.id = clip_render_jobs.clip_id AND (c.creator_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR c.pov_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))))',
            v_user
          );
        END IF;

        IF to_regclass('public.player_profiles') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT, UPDATE ON TABLE public.player_profiles TO %I',
            v_user
          );
        END IF;

        -- Row-level security on player_profiles: public read, write strictly own row
        IF to_regclass('public.player_profiles') IS NOT NULL THEN
          EXECUTE 'ALTER TABLE public.player_profiles ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS player_profiles_player_select ON public.player_profiles';
          EXECUTE 'DROP POLICY IF EXISTS player_profiles_player_insert ON public.player_profiles';
          EXECUTE 'DROP POLICY IF EXISTS player_profiles_player_update ON public.player_profiles';
          EXECUTE format(
            'CREATE POLICY player_profiles_player_select ON public.player_profiles FOR SELECT TO %I USING (true)',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY player_profiles_player_insert ON public.player_profiles FOR INSERT TO %I WITH CHECK (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY player_profiles_player_update ON public.player_profiles FOR UPDATE TO %I USING (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')) WITH CHECK (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
        END IF;

        -- Players can submit match review flags and read only their own rows;
        -- exclude staff-only resolution_note and resolved_by_steam_id at column level
        IF to_regclass('public.match_review_flags') IS NOT NULL THEN
          EXECUTE format('REVOKE ALL ON TABLE public.match_review_flags FROM %I', v_user);
          EXECUTE format(
            'GRANT SELECT (id, match_id, reporter_steam_id, is_participant, reason, details, status, resolved_at, created_at, updated_at) ON TABLE public.match_review_flags TO %I',
            v_user
          );
          EXECUTE format(
            'GRANT INSERT (match_id, reporter_steam_id, is_participant, reason, details, status) ON TABLE public.match_review_flags TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.match_review_flags ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS match_review_flags_player_select ON public.match_review_flags';
          EXECUTE 'DROP POLICY IF EXISTS match_review_flags_player_insert ON public.match_review_flags';
          EXECUTE format(
            'CREATE POLICY match_review_flags_player_select ON public.match_review_flags FOR SELECT TO %I USING (reporter_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY match_review_flags_player_insert ON public.match_review_flags FOR INSERT TO %I WITH CHECK (reporter_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
        END IF;

        -- Players generate fresh Discord link codes and revoke only their own pending codes
        IF to_regclass('public.discord_link_tokens') IS NOT NULL THEN
          EXECUTE format('REVOKE ALL ON TABLE public.discord_link_tokens FROM %I', v_user);
          EXECUTE format(
            'GRANT SELECT, INSERT, DELETE ON TABLE public.discord_link_tokens TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.discord_link_tokens ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS discord_link_tokens_player_select ON public.discord_link_tokens';
          EXECUTE 'DROP POLICY IF EXISTS discord_link_tokens_player_insert ON public.discord_link_tokens';
          EXECUTE 'DROP POLICY IF EXISTS discord_link_tokens_player_delete ON public.discord_link_tokens';
          EXECUTE format(
            'CREATE POLICY discord_link_tokens_player_select ON public.discord_link_tokens FOR SELECT TO %I USING (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY discord_link_tokens_player_insert ON public.discord_link_tokens FOR INSERT TO %I WITH CHECK (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY discord_link_tokens_player_delete ON public.discord_link_tokens FOR DELETE TO %I USING (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
        END IF;

        -- Players can view only their own Discord link; unlinking goes strictly through
        -- SECURITY DEFINER player_unlink_own_discord() so active-pickup checks & queue cleanup run atomically
        IF to_regclass('public.discord_links') IS NOT NULL THEN
          EXECUTE format('REVOKE ALL ON TABLE public.discord_links FROM %I', v_user);
          EXECUTE format(
            'GRANT SELECT ON TABLE public.discord_links TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.discord_links ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS discord_links_player_select ON public.discord_links';
          EXECUTE format(
            'CREATE POLICY discord_links_player_select ON public.discord_links FOR SELECT TO %I USING (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
        END IF;

        -- Phase 6: competitions & cup RLS isolation keyed on warfork.steam_id
        IF to_regclass('public.competition_event_deliveries') IS NOT NULL THEN
          EXECUTE format(
            'REVOKE ALL ON TABLE public.competition_event_deliveries FROM %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.competition_event_deliveries ENABLE ROW LEVEL SECURITY';
        END IF;

        IF to_regclass('public.competition_host_permissions') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT ON TABLE public.competition_host_permissions TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.competition_host_permissions ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS competition_host_permissions_player_select ON public.competition_host_permissions';
          EXECUTE format(
            'CREATE POLICY competition_host_permissions_player_select ON public.competition_host_permissions FOR SELECT TO %I USING (steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))',
            v_user
          );
        END IF;

        IF to_regclass('public.competitions') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT ON TABLE public.competitions TO %I',
            v_user
          );
          EXECUTE format(
            'GRANT UPDATE (slug, title, description, gametype, super_region, regions, mappool_slugs, starts_at, ends_at, status, winner_steam_id, runner_up_steam_id, third_place_steam_id, started_at, completed_at, updated_at) ON TABLE public.competitions TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.competitions ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS competitions_player_select ON public.competitions';
          EXECUTE 'DROP POLICY IF EXISTS competitions_player_insert ON public.competitions';
          EXECUTE 'DROP POLICY IF EXISTS competitions_player_update ON public.competitions';
          EXECUTE format(
            'CREATE POLICY competitions_player_select ON public.competitions FOR SELECT TO %I USING (status <> ''draft'' OR created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = competitions.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY competitions_player_insert ON public.competitions FOR INSERT TO %I WITH CHECK (created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') AND EXISTS (SELECT 1 FROM public.competition_host_permissions chp WHERE chp.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') AND chp.is_active = true AND competitions.type = ANY(chp.allowed_types)))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY competitions_player_update ON public.competitions FOR UPDATE TO %I USING (created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = competitions.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))) WITH CHECK (created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = competitions.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))',
            v_user
          );
        END IF;

        IF to_regclass('public.competition_admins') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT, DELETE ON TABLE public.competition_admins TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.competition_admins ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS competition_admins_player_select ON public.competition_admins';
          EXECUTE 'DROP POLICY IF EXISTS competition_admins_player_insert ON public.competition_admins';
          EXECUTE 'DROP POLICY IF EXISTS competition_admins_player_delete ON public.competition_admins';
          -- Unconditional public SELECT prevents RLS recursion with competitions policies
          EXECUTE format(
            'CREATE POLICY competition_admins_player_select ON public.competition_admins FOR SELECT TO %I USING (true)',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY competition_admins_player_insert ON public.competition_admins FOR INSERT TO %I WITH CHECK (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = competition_admins.competition_id AND c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY competition_admins_player_delete ON public.competition_admins FOR DELETE TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = competition_admins.competition_id AND c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))',
            v_user
          );
        END IF;

        IF to_regclass('public.cup_settings') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT, UPDATE ON TABLE public.cup_settings TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.cup_settings ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS cup_settings_player_select ON public.cup_settings';
          EXECUTE 'DROP POLICY IF EXISTS cup_settings_player_insert ON public.cup_settings';
          EXECUTE 'DROP POLICY IF EXISTS cup_settings_player_update ON public.cup_settings';
          EXECUTE format(
            'CREATE POLICY cup_settings_player_select ON public.cup_settings FOR SELECT TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_settings.competition_id AND (c.status <> ''draft'' OR c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY cup_settings_player_insert ON public.cup_settings FOR INSERT TO %I WITH CHECK (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_settings.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY cup_settings_player_update ON public.cup_settings FOR UPDATE TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_settings.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))))) WITH CHECK (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_settings.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
        END IF;

        IF to_regclass('public.cup_registrations') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cup_registrations TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.cup_registrations ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS cup_registrations_player_select ON public.cup_registrations';
          EXECUTE 'DROP POLICY IF EXISTS cup_registrations_player_insert ON public.cup_registrations';
          EXECUTE 'DROP POLICY IF EXISTS cup_registrations_player_update ON public.cup_registrations';
          EXECUTE 'DROP POLICY IF EXISTS cup_registrations_player_delete ON public.cup_registrations';
          EXECUTE format(
            'CREATE POLICY cup_registrations_player_select ON public.cup_registrations FOR SELECT TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_registrations.competition_id AND (c.status <> ''draft'' OR c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY cup_registrations_player_insert ON public.cup_registrations FOR INSERT TO %I WITH CHECK ((steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') AND EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_registrations.competition_id AND c.status IN (''registration'', ''check_in''))) OR EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_registrations.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY cup_registrations_player_update ON public.cup_registrations FOR UPDATE TO %I USING ((steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') AND status <> ''disqualified'') OR EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_registrations.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))))) WITH CHECK ((steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') AND status <> ''disqualified'') OR EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_registrations.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY cup_registrations_player_delete ON public.cup_registrations FOR DELETE TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = cup_registrations.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
        END IF;

        FOREACH tbl IN ARRAY ARRAY[
          'cup_matches',
          'cup_match_games',
          'cup_vods'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I',
              tbl,
              v_user
            );
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_player_select', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_player_insert', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_player_update', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_player_delete', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR SELECT TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.status <> ''draft'' OR c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
              tbl || '_player_select',
              tbl,
              v_user,
              tbl
            );
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR INSERT TO %I WITH CHECK (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
              tbl || '_player_insert',
              tbl,
              v_user,
              tbl
            );
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR UPDATE TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))))) WITH CHECK (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
              tbl || '_player_update',
              tbl,
              v_user,
              tbl,
              tbl
            );
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR DELETE TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
              tbl || '_player_delete',
              tbl,
              v_user,
              tbl
            );
          END IF;
        END LOOP;

        -- Phase 6B: Ceremonial DM & Map Veto tables (draft-guarded SELECT; creator/co-admin writes)
        FOREACH tbl IN ARRAY ARRAY[
          'cup_ceremonial_dm',
          'cup_ceremonial_dm_results',
          'cup_match_vetoes'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I',
              tbl,
              v_user
            );
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_player_select', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_player_insert', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_player_update', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_player_delete', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR SELECT TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.status <> ''draft'' OR c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
              tbl || '_player_select',
              tbl,
              v_user,
              tbl
            );
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR INSERT TO %I WITH CHECK (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
              tbl || '_player_insert',
              tbl,
              v_user,
              tbl
            );
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR UPDATE TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), ''''))))) WITH CHECK (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
              tbl || '_player_update',
              tbl,
              v_user,
              tbl,
              tbl
            );
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR DELETE TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
              tbl || '_player_delete',
              tbl,
              v_user,
              tbl
            );
          END IF;
        END LOOP;

        IF to_regclass('public.competition_discord_channels') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, DELETE ON TABLE public.competition_discord_channels TO %I',
            v_user
          );
          EXECUTE 'ALTER TABLE public.competition_discord_channels ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS competition_discord_channels_player_select ON public.competition_discord_channels';
          EXECUTE 'DROP POLICY IF EXISTS competition_discord_channels_player_delete ON public.competition_discord_channels';
          EXECUTE format(
            'CREATE POLICY competition_discord_channels_player_select ON public.competition_discord_channels FOR SELECT TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = competition_discord_channels.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
          EXECUTE format(
            'CREATE POLICY competition_discord_channels_player_delete ON public.competition_discord_channels FOR DELETE TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = competition_discord_channels.competition_id AND (c.created_by_steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''') OR EXISTS (SELECT 1 FROM public.competition_admins ca WHERE ca.competition_id = c.id AND ca.steam_id = NULLIF(current_setting(''warfork.steam_id'', true), '''')))))',
            v_user
          );
        END IF;

        IF to_regprocedure('public.player_unlink_own_discord()') IS NOT NULL THEN
          EXECUTE format(
            'GRANT EXECUTE ON FUNCTION public.player_unlink_own_discord() TO %I',
            v_user
          );
        END IF;

        IF to_regprocedure('public.admin_unlink_player_discord(varchar)') IS NOT NULL THEN
          EXECUTE format(
            'REVOKE ALL ON FUNCTION public.admin_unlink_player_discord(varchar) FROM %I',
            v_user
          );
        END IF;

        FOREACH seq IN ARRAY ARRAY[
          'clip_exports_id_seq',
          'clip_render_jobs_id_seq',
          'match_review_flags_id_seq',
          'discord_link_tokens_id_seq',
          'competitions_id_seq',
          'cup_registrations_id_seq',
          'cup_matches_id_seq',
          'cup_match_games_id_seq',
          'cup_vods_id_seq',
          'cup_ceremonial_dm_results_id_seq'
        ] LOOP
          IF to_regclass(format('public.%I', seq)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT USAGE, SELECT ON SEQUENCE public.%I TO %I',
              seq,
              v_user
            );
          END IF;
        END LOOP;
      END
      $$;
    `);

    await client.query("COMMIT");
    console.log(
      `[db] Player web role "${role}" ensured with least-privilege scoped write access.`,
    );
    return { status: "configured", role };
  } catch (err) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw err;
  } finally {
    client?.release();
    await pool.end();
  }
}

if (isMainModule(import.meta.url)) {
  ensurePlayerWebRole()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to ensure player web database role:", err);
      process.exit(1);
    });
}
