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
  const client = await pool.connect();

  try {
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
        EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA public TO %I', v_user);
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM %I',
          v_user
        );

        IF to_regclass('public.player_profiles') IS NOT NULL THEN
          EXECUTE 'DROP POLICY IF EXISTS player_profiles_web_select ON public.player_profiles';
          EXECUTE format(
            'CREATE POLICY player_profiles_web_select ON public.player_profiles FOR SELECT TO %I USING (true)',
            v_user
          );
        END IF;

        -- Keep admin auth/session/audit/job/moderation-event, player session,
        -- internal R2 telemetry, clip permissions, personal exports, match review
        -- flags, and Discord link tables unreadable to the public web role
        FOREACH tbl IN ARRAY ARRAY[
          'admin_users',
          'admin_sessions',
          'admin_audit_logs',
          'admin_jobs',
          'moderation_events',
          'player_sessions',
          'r2_usage_snapshots',
          'clip_permissions',
          'clip_exports',
          'match_review_flags',
          'discord_link_tokens',
          'discord_links',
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
      END
      $$;
    `);

    await client.query("COMMIT");
    console.log(
      `[db] Read-only web role "${role}" ensured with SELECT-only privileges.`,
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
  ensureReadOnlyWebRole()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to ensure read-only web database role:", err);
      process.exit(1);
    });
}
