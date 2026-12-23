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
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO %I',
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

        -- Players can submit match review flags and read their own rows, never UPDATE/DELETE
        IF to_regclass('public.match_review_flags') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT ON TABLE public.match_review_flags TO %I',
            v_user
          );
        END IF;

        -- Players generate fresh Discord link codes and revoke their own prior pending codes
        IF to_regclass('public.discord_link_tokens') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT, DELETE ON TABLE public.discord_link_tokens TO %I',
            v_user
          );
        END IF;

        -- Players can view their own Discord link and unlink it; only the bot/owner inserts or updates
        IF to_regclass('public.discord_links') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, DELETE ON TABLE public.discord_links TO %I',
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
