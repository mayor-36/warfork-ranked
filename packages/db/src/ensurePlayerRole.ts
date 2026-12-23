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
  const client = await pool.connect();

  try {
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
        EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA public TO %I', v_user);
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM %I',
          v_user
        );

        -- Explicitly keep admin, moderation-event, internal R2 telemetry,
        -- and Discord/pickup operational tables unreadable to the player role
        FOREACH tbl IN ARRAY ARRAY[
          'admin_users',
          'admin_sessions',
          'admin_audit_logs',
          'admin_jobs',
          'moderation_events',
          'r2_usage_snapshots',
          'discord_server_configs',
          'discord_channel_configs',
          'pickup_user_prefs',
          'pickup_queue_entries',
          'pickup_matches',
          'pickup_match_players',
          'pickup_active_players',
          'discord_feed_deliveries'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', tbl, v_user);
          END IF;
        END LOOP;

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

        -- Scoped write grants strictly for Steam player sessions & clip actions
        IF to_regclass('public.player_sessions') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.player_sessions TO %I',
            v_user
          );
        END IF;

        -- Players never insert or hard-delete clips (soft-hide & timing edits use UPDATE)
        IF to_regclass('public.clips') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, UPDATE ON TABLE public.clips TO %I',
            v_user
          );
        END IF;

        FOREACH tbl IN ARRAY ARRAY[
          'clip_exports',
          'clip_render_jobs',
          'player_profiles'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO %I',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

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
          'discord_link_tokens_id_seq'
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
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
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
