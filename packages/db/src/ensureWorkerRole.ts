import type { PoolClient } from "pg";
import { createPool } from "./client.js";
import { validatePgRoleName } from "./ensureReadOnlyRole.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";

export const DEFAULT_WORKER_DB_USER = "warfork_worker";

export interface EnsureWorkerRoleOptions {
  databaseUrl?: string;
  workerUser?: string;
  workerPassword?: string;
}

export interface EnsureWorkerRoleResult {
  status: "skipped" | "configured";
  role: string;
}

/**
 * Idempotently provisions a dedicated least-privilege non-superuser PostgreSQL role
 * (`warfork_worker`) used by `apps/worker` for match ingestion, rating updates,
 * UDP polling, admin job execution, clip ingestion/retention, and token sweeps.
 *
 * Grants strictly allowlisted table and sequence privileges (no superuser, no DDL,
 * no session/private-bot table access). Skips cleanly when `POSTGRES_WORKER_PASSWORD`
 * is unset (e.g. local dev).
 */
export async function ensureWorkerRole(
  options: EnsureWorkerRoleOptions = {},
): Promise<EnsureWorkerRoleResult> {
  loadWorkspaceEnv();

  const role = validatePgRoleName(
    options.workerUser ??
      process.env.POSTGRES_WORKER_USER ??
      DEFAULT_WORKER_DB_USER,
  );
  const password = (
    options.workerPassword ??
    process.env.POSTGRES_WORKER_PASSWORD ??
    ""
  ).trim();

  if (password.length === 0) {
    console.log(
      `[db] POSTGRES_WORKER_PASSWORD is not set; skipping worker role "${role}" provisioning.`,
    );
    return { status: "skipped", role };
  }

  const pool = createPool(options.databaseUrl, { statement_timeout: 30_000 });
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('warfork.wrk_user', $1, true), set_config('warfork.wrk_pass', $2, true)",
      [role, password],
    );

    await client.query(`
      DO $$
      DECLARE
        v_user text := current_setting('warfork.wrk_user');
        v_pass text := current_setting('warfork.wrk_pass');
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
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
          v_user
        );

        -- Worker-owned and operational tables (full CRUD)
        FOREACH tbl IN ARRAY ARRAY[
          'servers',
          'players',
          'player_aliases',
          'matches',
          'match_participants',
          'player_ratings',
          'rating_history',
          'player_achievements',
          'maps',
          'live_server_snapshots',
          'admin_jobs',
          'clip_hud_assets',
          'clips',
          'clip_exports',
          'clip_render_jobs',
          'r2_usage_snapshots',
          'competitions',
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
          'player_client_settings',
          'steam_player_summaries',
          'player_account_links'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        -- Append-only event/audit tables: SELECT + INSERT only (no UPDATE/DELETE, S2-06)
        FOREACH tbl IN ARRAY ARRAY[
          'admin_audit_logs',
          'moderation_events'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT SELECT, INSERT ON TABLE public.%I TO %I',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        -- Worker only sweeps expired discord_link_tokens (SELECT + DELETE, S2-06)
        IF to_regclass('public.discord_link_tokens') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, DELETE ON TABLE public.discord_link_tokens TO %I',
            v_user
          );
        END IF;

        -- Bot-internal server provisioning updates pickup_matches.server_id
        IF to_regclass('public.pickup_matches') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, UPDATE ON TABLE public.pickup_matches TO %I',
            v_user
          );
        END IF;

        -- Read-only reference tables consulted by worker
        FOREACH tbl IN ARRAY ARRAY[
          'admin_users',
          'player_bans',
          'player_moderation',
          'slur_rules',
          'slur_allowlist',
          'clip_permissions',
          'clip_render_presets',
          'pickup_mappools',
          'pickup_community_servers'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', tbl, v_user);
          END IF;
        END LOOP;

        -- Sequences strictly for tables the worker inserts into
        FOREACH seq IN ARRAY ARRAY[
          'servers_id_seq',
          'player_aliases_id_seq',
          'matches_id_seq',
          'match_participants_id_seq',
          'rating_history_id_seq',
          'admin_audit_logs_id_seq',
          'admin_jobs_id_seq',
          'moderation_events_id_seq',
          'clip_hud_assets_id_seq',
          'clips_id_seq',
          'clip_exports_id_seq',
          'clip_render_jobs_id_seq',
          'r2_usage_snapshots_id_seq',
          'competitions_id_seq',
          'cup_registrations_id_seq',
          'cup_matches_id_seq',
          'cup_match_games_id_seq',
          'cup_vods_id_seq',
          'cup_ceremonial_dm_results_id_seq',
          'xp_events_id_seq',
          'player_client_settings_id_seq'
        ] LOOP
          IF to_regclass(format('public.%I', seq)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT USAGE, SELECT ON SEQUENCE public.%I TO %I',
              seq,
              v_user
            );
          END IF;
        END LOOP;

        -- Defense-in-depth explicit REVOKE ALL on unrelated/session tables
        FOREACH tbl IN ARRAY ARRAY[
          'admin_sessions',
          'player_sessions',
          'match_review_flags',
          'discord_links',
          'discord_server_configs',
          'discord_channel_configs',
          'pickup_user_prefs',
          'pickup_queue_entries',
          'pickup_match_players',
          'pickup_active_players',
          'discord_feed_deliveries',
          'competition_host_permissions',
          'competition_admins',
          'competition_discord_channels',
          'competition_event_deliveries'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', tbl, v_user);
          END IF;
        END LOOP;

        -- RLS policies allowing worker operational access on RLS-enabled tables
        IF to_regclass('public.discord_link_tokens') IS NOT NULL THEN
          EXECUTE 'DROP POLICY IF EXISTS discord_link_tokens_worker_sweep ON public.discord_link_tokens';
          EXECUTE format(
            'CREATE POLICY discord_link_tokens_worker_sweep ON public.discord_link_tokens FOR ALL TO %I USING (true) WITH CHECK (true)',
            v_user
          );
        END IF;

        FOREACH tbl IN ARRAY ARRAY[
          'clips',
          'clip_exports',
          'clip_render_jobs',
          'competitions',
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
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_worker_all', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR ALL TO %I USING (true) WITH CHECK (true)',
              tbl || '_worker_all',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        IF to_regclass('public.clip_permissions') IS NOT NULL THEN
          EXECUTE 'DROP POLICY IF EXISTS clip_permissions_worker_select ON public.clip_permissions';
          EXECUTE format(
            'CREATE POLICY clip_permissions_worker_select ON public.clip_permissions FOR SELECT TO %I USING (true)',
            v_user
          );
        END IF;
      END
      $$;
    `);

    await client.query("COMMIT");
    console.log(
      `[db] Worker role "${role}" ensured with least-privilege operational access.`,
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
  ensureWorkerRole()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to ensure worker database role:", err);
      process.exit(1);
    });
}
