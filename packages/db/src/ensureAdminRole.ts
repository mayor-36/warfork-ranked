import type { PoolClient } from "pg";
import { createPool } from "./client.js";
import { validatePgRoleName } from "./ensureReadOnlyRole.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";

export const DEFAULT_ADMIN_DB_USER = "warfork_admin";

export interface EnsureAdminRoleOptions {
  databaseUrl?: string;
  adminUser?: string;
  adminPassword?: string;
}

export interface EnsureAdminRoleResult {
  status: "skipped" | "configured";
  role: string;
}

/**
 * Idempotently provisions a dedicated least-privilege write role (`warfork_admin`)
 * used exclusively by `/auth/*` and `/admin/*` handlers in `apps/web`.
 *
 * Grants `SELECT` on public tables plus `INSERT/UPDATE/DELETE` strictly on:
 * `maps`, `matches`, `servers`, `admin_users`, `admin_sessions`, `admin_audit_logs`, and `admin_jobs`.
 * Never grants write privileges on `player_ratings`, `rating_history`, `players`,
 * `player_aliases`, `match_participants`, or `live_server_snapshots`.
 */
export async function ensureAdminWebRole(
  options: EnsureAdminRoleOptions = {},
): Promise<EnsureAdminRoleResult> {
  loadWorkspaceEnv();

  const role = validatePgRoleName(
    options.adminUser ?? process.env.POSTGRES_ADMIN_USER ?? DEFAULT_ADMIN_DB_USER,
  );
  const password = (
    options.adminPassword ?? process.env.POSTGRES_ADMIN_PASSWORD ?? ""
  ).trim();

  if (password.length === 0) {
    console.log(
      `[db] POSTGRES_ADMIN_PASSWORD is not set; skipping admin role "${role}" provisioning.`,
    );
    return { status: "skipped", role };
  }

  const pool = createPool(options.databaseUrl, { statement_timeout: 30_000 });
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('warfork.adm_user', $1, true), set_config('warfork.adm_pass', $2, true)",
      [role, password],
    );

    await client.query(`
      DO $$
      DECLARE
        v_user text := current_setting('warfork.adm_user');
        v_pass text := current_setting('warfork.adm_pass');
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

        FOREACH tbl IN ARRAY ARRAY[
          'maps',
          'matches',
          'servers',
          'admin_users',
          'admin_sessions',
          'admin_jobs',
          'player_bans',
          'player_moderation',
          'slur_rules',
          'slur_allowlist',
          'clip_permissions',
          'clip_render_presets',
          'clip_hud_assets',
          'clips',
          'clip_exports',
          'clip_render_jobs',
          'player_sessions',
          'player_profiles',
          'match_review_flags',
          'discord_links',
          'pickup_mappools',
          'pickup_community_servers',
          'competition_host_permissions',
          'competitions',
          'competition_admins',
          'competition_discord_channels',
          'cup_settings',
          'cup_registrations',
          'cup_matches',
          'cup_match_games',
          'cup_vods',
          'cup_ceremonial_dm',
          'cup_ceremonial_dm_results',
          'cup_match_vetoes',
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

        -- Append-only audit logs: SELECT + INSERT only (no UPDATE/DELETE, S2-06)
        IF to_regclass('public.admin_audit_logs') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, INSERT ON TABLE public.admin_audit_logs TO %I',
            v_user
          );
        END IF;

        -- Staff moderation telemetry (read-only SELECT for /admin/moderation)
        IF to_regclass('public.player_client_settings') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT ON TABLE public.player_client_settings TO %I',
            v_user
          );
        END IF;

        -- Public Steam summary cache (read-only SELECT for cup management / moderation)
        IF to_regclass('public.steam_player_summaries') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT ON TABLE public.steam_player_summaries TO %I',
            v_user
          );
        END IF;

        FOREACH seq IN ARRAY ARRAY[
          'matches_id_seq',
          'servers_id_seq',
          'admin_audit_logs_id_seq',
          'admin_jobs_id_seq',
          'player_bans_id_seq',
          'slur_rules_id_seq',
          'slur_allowlist_id_seq',
          'moderation_events_id_seq',
          'clip_render_presets_id_seq',
          'clip_hud_assets_id_seq',
          'clips_id_seq',
          'clip_exports_id_seq',
          'clip_render_jobs_id_seq',
          'match_review_flags_id_seq',
          'discord_link_tokens_id_seq',
          'pickup_mappools_id_seq',
          'pickup_community_servers_id_seq',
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

        -- RLS policies allowing warfork_admin full staff access on RLS-enabled tables
        FOREACH tbl IN ARRAY ARRAY[
          'player_profiles',
          'match_review_flags',
          'discord_links',
          'discord_link_tokens',
          'clips',
          'clip_exports',
          'clip_render_jobs',
          'clip_permissions',
          'competition_host_permissions',
          'competitions',
          'competition_admins',
          'competition_discord_channels',
          'competition_event_deliveries',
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
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_admin_all', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR ALL TO %I USING (true) WITH CHECK (true)',
              tbl || '_admin_all',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        IF to_regprocedure('public.admin_unlink_player_discord(varchar)') IS NOT NULL THEN
          EXECUTE format(
            'GRANT EXECUTE ON FUNCTION public.admin_unlink_player_discord(varchar) TO %I',
            v_user
          );
        END IF;
      END
      $$;
    `);

    await client.query("COMMIT");
    console.log(
      `[db] Admin web role "${role}" ensured with least-privilege scoped write access.`,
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
  ensureAdminWebRole()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to ensure admin web database role:", err);
      process.exit(1);
    });
}
