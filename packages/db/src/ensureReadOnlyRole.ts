import type { PoolClient } from "pg";
import { createPool } from "./client.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";

export const DEFAULT_WEB_DB_USER = "warfork_web";
const PG_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]{0,62}$/;

export interface EnsureReadOnlyRoleOptions {
  databaseUrl?: string;
  webUser?: string;
  webPassword?: string;
}

export interface EnsureReadOnlyRoleResult {
  status: "skipped" | "configured";
  role: string;
}

export function validatePgRoleName(role: string): string {
  const trimmed = role.trim();
  if (!PG_IDENTIFIER_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid PostgreSQL role name "${role}": must match ${PG_IDENTIFIER_REGEX.source}.`,
    );
  }
  return trimmed;
}

/**
 * Idempotently provisions a dedicated least-privilege read-only PostgreSQL role
 * for the public web application (`SELECT` only on `public` schema tables).
 * Skips cleanly when `POSTGRES_WEB_PASSWORD` is unset (e.g. local dev).
 */
export async function ensureReadOnlyWebRole(
  options: EnsureReadOnlyRoleOptions = {},
): Promise<EnsureReadOnlyRoleResult> {
  loadWorkspaceEnv();

  const role = validatePgRoleName(
    options.webUser ?? process.env.POSTGRES_WEB_USER ?? DEFAULT_WEB_DB_USER,
  );
  const password = (
    options.webPassword ?? process.env.POSTGRES_WEB_PASSWORD ?? ""
  ).trim();

  if (password.length === 0) {
    console.log(
      `[db] POSTGRES_WEB_PASSWORD is not set; skipping read-only role "${role}" provisioning.`,
    );
    return { status: "skipped", role };
  }

  const pool = createPool(options.databaseUrl, { statement_timeout: 30_000 });
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('warfork.ro_user', $1, true), set_config('warfork.ro_pass', $2, true)",
      [role, password],
    );

    await client.query(`
      DO $$
      DECLARE
        v_user text := current_setting('warfork.ro_user');
        v_pass text := current_setting('warfork.ro_pass');
        v_db   text := current_database();
        tbl    text;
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
          'clips',
          'clip_render_jobs',
          'player_profiles',
          'pickup_mappools',
          'competitions',
          'competition_admins',
          'cup_settings',
          'cup_registrations',
          'cup_matches',
          'cup_match_games',
          'cup_vods',
          'cup_ceremonial_dm',
          'cup_ceremonial_dm_results',
          'cup_match_vetoes',
          'player_xp',
          'xp_events',
          'steam_player_summaries'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', tbl, v_user);
          END IF;
        END LOOP;

        -- Explicit defense-in-depth revocation of private operational tables
        FOREACH tbl IN ARRAY ARRAY[
          'competition_host_permissions',
          'competition_discord_channels',
          'competition_event_deliveries',
          'pickup_community_servers',
          'player_client_settings'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', tbl, v_user);
          END IF;
        END LOOP;

        -- Permissive SELECT RLS policies on non-draft RLS-enabled public tables
        FOREACH tbl IN ARRAY ARRAY[
          'player_profiles',
          'clips',
          'clip_render_jobs'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_web_select', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR SELECT TO %I USING (true)',
              tbl || '_web_select',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        IF to_regclass('public.competitions') IS NOT NULL THEN
          EXECUTE 'ALTER TABLE public.competitions ENABLE ROW LEVEL SECURITY';
          EXECUTE 'DROP POLICY IF EXISTS competitions_web_select ON public.competitions';
          EXECUTE format(
            'CREATE POLICY competitions_web_select ON public.competitions FOR SELECT TO %I USING (status <> ''draft'')',
            v_user
          );
        END IF;

        -- Draft-guarded SELECT RLS policies on all child competition/cup tables (S2-03, G2-XB-02)
        FOREACH tbl IN ARRAY ARRAY[
          'competition_admins',
          'cup_settings',
          'cup_registrations',
          'cup_matches',
          'cup_match_games',
          'cup_vods',
          'cup_ceremonial_dm',
          'cup_ceremonial_dm_results',
          'cup_match_vetoes'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_web_select', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR SELECT TO %I USING (EXISTS (SELECT 1 FROM public.competitions c WHERE c.id = %I.competition_id AND c.status <> ''draft''))',
              tbl || '_web_select',
              tbl,
              v_user,
              tbl
            );
          END IF;
        END LOOP;

        -- Column-level SELECT restrictions for tables containing staff-only fields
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
      END
      $$;
    `);

    await client.query("COMMIT");
    console.log(
      `[db] Read-only web role "${role}" ensured with SELECT-only privileges.`,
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
  ensureReadOnlyWebRole()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to ensure read-only web database role:", err);
      process.exit(1);
    });
}
