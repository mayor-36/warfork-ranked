import type { PoolClient } from "pg";
import { createPool } from "./client.js";
import { validatePgRoleName } from "./ensureReadOnlyRole.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";

export const DEFAULT_BOT_DB_USER = "warfork_bot";

export interface EnsureBotRoleOptions {
  databaseUrl?: string;
  botUser?: string;
  botPassword?: string;
}

export interface EnsureBotRoleResult {
  status: "skipped" | "configured";
  role: string;
}

/**
 * Idempotently provisions a dedicated least-privilege PostgreSQL role (`warfork_bot`)
 * used exclusively by `apps/bot` (Phase 4 Discord pickup, queue & stats bot).
 *
 * Grants strictly allowlisted `SELECT` on shared read tables, CRUD on bot-owned &
 * link tables, `SELECT, UPDATE` on `discord_link_tokens`, and `INSERT` on
 * `admin_audit_logs`. Explicitly revokes all access to session, moderation event,
 * R2 telemetry, clip, match review flag, and admin job tables.
 * Skips cleanly when `POSTGRES_BOT_PASSWORD` is unset (e.g. local dev).
 */
export async function ensureBotRole(
  options: EnsureBotRoleOptions = {},
): Promise<EnsureBotRoleResult> {
  loadWorkspaceEnv();

  const role = validatePgRoleName(
    options.botUser ?? process.env.POSTGRES_BOT_USER ?? DEFAULT_BOT_DB_USER,
  );
  const password = (
    options.botPassword ?? process.env.POSTGRES_BOT_PASSWORD ?? ""
  ).trim();

  if (password.length === 0) {
    console.log(
      `[db] POSTGRES_BOT_PASSWORD is not set; skipping bot role "${role}" provisioning.`,
    );
    return { status: "skipped", role };
  }

  const pool = createPool(options.databaseUrl, { statement_timeout: 30_000 });
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('warfork.bot_user', $1, true), set_config('warfork.bot_pass', $2, true)",
      [role, password],
    );

    await client.query(`
      DO $$
      DECLARE
        v_user text := current_setting('warfork.bot_user');
        v_pass text := current_setting('warfork.bot_pass');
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

        -- Public & shared read-only tables (excluding servers, granted column-level below)
        FOREACH tbl IN ARRAY ARRAY[
          'live_server_snapshots',
          'players',
          'player_aliases',
          'player_profiles',
          'matches',
          'match_participants',
          'player_ratings',
          'rating_history',
          'player_achievements',
          'maps',
          'player_bans',
          'player_moderation',
          'slur_rules',
          'slur_allowlist',
          'admin_users',
          'competition_host_permissions',
          'competitions',
          'competition_admins',
          'cup_settings',
          'cup_match_games',
          'cup_vods',
          'cup_ceremonial_dm_results',
          'steam_player_summaries'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', tbl, v_user);
          END IF;
        END LOOP;

        -- Column-level SELECT on servers (never expose RCON, SFTP, or API token columns)
        IF to_regclass('public.servers') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT (id, slug, name, host, udp_port, region, installed_maps, installed_maps_synced_at, is_active, archived_at, created_at, updated_at) ON TABLE public.servers TO %I',
            v_user
          );
        END IF;

        -- Column-level SELECT on player_account_links (exclude staff reason & actor)
        IF to_regclass('public.player_account_links') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT (alt_steam_id, primary_steam_id, alt_last_name, linked_at) ON TABLE public.player_account_links TO %I',
            v_user
          );
        END IF;

        -- Bot-owned & Discord link tables (full CRUD)
        FOREACH tbl IN ARRAY ARRAY[
          'discord_links',
          'pickup_mappools',
          'pickup_community_servers',
          'discord_server_configs',
          'discord_channel_configs',
          'pickup_user_prefs',
          'pickup_queue_entries',
          'pickup_matches',
          'pickup_match_players',
          'pickup_active_players',
          'discord_feed_deliveries',
          'cup_registrations',
          'competition_discord_channels',
          'competition_event_deliveries',
          'cup_match_vetoes'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        -- Column-scoped UPDATE on cup_matches for server assignment & notification timestamps
        IF to_regclass('public.cup_matches') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT ON TABLE public.cup_matches TO %I',
            v_user
          );
          EXECUTE format(
            'GRANT UPDATE (server_id, server_provisioned_at, ready_notified_at, result_notified_at, updated_at) ON TABLE public.cup_matches TO %I',
            v_user
          );
        END IF;

        -- Column-scoped UPDATE on cup_ceremonial_dm for server assignment & notification timestamps
        IF to_regclass('public.cup_ceremonial_dm') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT ON TABLE public.cup_ceremonial_dm TO %I',
            v_user
          );
          EXECUTE format(
            'GRANT UPDATE (server_id, server_provisioned_at, notified_at, updated_at) ON TABLE public.cup_ceremonial_dm TO %I',
            v_user
          );
        END IF;

        -- Atomic Discord link token redemption only (never INSERT or DELETE)
        IF to_regclass('public.discord_link_tokens') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT, UPDATE ON TABLE public.discord_link_tokens TO %I',
            v_user
          );
        END IF;

        -- Append-only audit logging for Discord-triggered staff actions
        IF to_regclass('public.admin_audit_logs') IS NOT NULL THEN
          EXECUTE format(
            'GRANT INSERT ON TABLE public.admin_audit_logs TO %I',
            v_user
          );
        END IF;

        -- Sequences strictly for tables the bot inserts into
        FOREACH seq IN ARRAY ARRAY[
          'pickup_mappools_id_seq',
          'pickup_community_servers_id_seq',
          'pickup_queue_entries_id_seq',
          'pickup_matches_id_seq',
          'admin_audit_logs_id_seq',
          'cup_registrations_id_seq'
        ] LOOP
          IF to_regclass(format('public.%I', seq)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT USAGE, SELECT ON SEQUENCE public.%I TO %I',
              seq,
              v_user
            );
          END IF;
        END LOOP;

        -- Defense-in-depth explicit REVOKE ALL on sensitive/unrelated tables
        FOREACH tbl IN ARRAY ARRAY[
          'admin_sessions',
          'player_sessions',
          'moderation_events',
          'r2_usage_snapshots',
          'clip_permissions',
          'clip_render_presets',
          'clip_hud_assets',
          'clips',
          'clip_exports',
          'clip_render_jobs',
          'match_review_flags',
          'admin_jobs',
          'player_client_settings'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', tbl, v_user);
          END IF;
        END LOOP;

        -- RLS policies allowing warfork_bot access on RLS-enabled Phase 3 tables
        IF to_regclass('public.player_profiles') IS NOT NULL THEN
          EXECUTE 'DROP POLICY IF EXISTS player_profiles_bot_select ON public.player_profiles';
          EXECUTE format(
            'CREATE POLICY player_profiles_bot_select ON public.player_profiles FOR SELECT TO %I USING (true)',
            v_user
          );
        END IF;

        FOREACH tbl IN ARRAY ARRAY[
          'discord_links',
          'discord_link_tokens',
          'cup_registrations',
          'competition_discord_channels',
          'competition_event_deliveries',
          'cup_match_vetoes'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_bot_all', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR ALL TO %I USING (true) WITH CHECK (true)',
              tbl || '_bot_all',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        -- RLS SELECT policies on Phase 6 / 6B competition & cup tables
        FOREACH tbl IN ARRAY ARRAY[
          'competition_host_permissions',
          'competitions',
          'competition_admins',
          'cup_settings',
          'cup_matches',
          'cup_match_games',
          'cup_vods',
          'cup_ceremonial_dm',
          'cup_ceremonial_dm_results'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_bot_select', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR SELECT TO %I USING (true)',
              tbl || '_bot_select',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        IF to_regclass('public.cup_matches') IS NOT NULL THEN
          EXECUTE 'DROP POLICY IF EXISTS cup_matches_bot_update ON public.cup_matches';
          EXECUTE format(
            'CREATE POLICY cup_matches_bot_update ON public.cup_matches FOR UPDATE TO %I USING (true) WITH CHECK (true)',
            v_user
          );
        END IF;

        IF to_regclass('public.cup_ceremonial_dm') IS NOT NULL THEN
          EXECUTE 'DROP POLICY IF EXISTS cup_ceremonial_dm_bot_update ON public.cup_ceremonial_dm';
          EXECUTE format(
            'CREATE POLICY cup_ceremonial_dm_bot_update ON public.cup_ceremonial_dm FOR UPDATE TO %I USING (true) WITH CHECK (true)',
            v_user
          );
        END IF;

        IF to_regprocedure('public.bot_unlink_discord_by_discord_id(varchar)') IS NOT NULL THEN
          EXECUTE format(
            'GRANT EXECUTE ON FUNCTION public.bot_unlink_discord_by_discord_id(varchar) TO %I',
            v_user
          );
        END IF;
      END
      $$;
    `);

    await client.query("COMMIT");
    console.log(
      `[db] Bot role "${role}" ensured with least-privilege Discord pickup access.`,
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
  ensureBotRole()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to ensure bot database role:", err);
      process.exit(1);
    });
}
