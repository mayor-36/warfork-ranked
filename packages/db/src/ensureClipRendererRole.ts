import type { PoolClient } from "pg";
import { createPool } from "./client.js";
import { validatePgRoleName } from "./ensureReadOnlyRole.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";

export const DEFAULT_CLIP_RENDERER_DB_USER = "warfork_clip_renderer";

export interface EnsureClipRendererRoleOptions {
  databaseUrl?: string;
  clipRendererUser?: string;
  clipRendererPassword?: string;
}

export interface EnsureClipRendererRoleResult {
  status: "skipped" | "configured";
  role: string;
}

/**
 * Idempotently provisions a dedicated ultra-minimal non-superuser PostgreSQL role
 * (`warfork_clip_renderer`) used exclusively by `apps/clip-renderer`.
 *
 * Grants strictly `SELECT, UPDATE` on `clip_render_jobs`, `clips`, `clip_exports`,
 * and `cup_vods`; `SELECT` on `clip_render_presets`, `clip_hud_assets`, `maps`,
 * `competitions`, `cup_matches`, and `cup_match_games`; and minimal column-level
 * `SELECT` on `matches (id, demo_r2_key, demo_filename)` plus player display-name
 * fields (`players`, `player_profiles`, `player_moderation`) for VOD title cards.
 * Never grants access to `servers`, `player_ratings`, `admin_*`, `discord_*`, or
 * session tables.
 * Skips cleanly when `POSTGRES_CLIP_RENDERER_PASSWORD` is unset (e.g. local dev).
 */
export async function ensureClipRendererRole(
  options: EnsureClipRendererRoleOptions = {},
): Promise<EnsureClipRendererRoleResult> {
  loadWorkspaceEnv();

  const role = validatePgRoleName(
    options.clipRendererUser ??
      process.env.POSTGRES_CLIP_RENDERER_USER ??
      DEFAULT_CLIP_RENDERER_DB_USER,
  );
  const password = (
    options.clipRendererPassword ??
    process.env.POSTGRES_CLIP_RENDERER_PASSWORD ??
    ""
  ).trim();

  if (password.length === 0) {
    console.log(
      `[db] POSTGRES_CLIP_RENDERER_PASSWORD is not set; skipping clip-renderer role "${role}" provisioning.`,
    );
    return { status: "skipped", role };
  }

  const pool = createPool(options.databaseUrl, { statement_timeout: 30_000 });
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('warfork.cr_user', $1, true), set_config('warfork.cr_pass', $2, true)",
      [role, password],
    );

    await client.query(`
      DO $$
      DECLARE
        v_user text := current_setting('warfork.cr_user');
        v_pass text := current_setting('warfork.cr_pass');
        v_db   text := current_database();
        tbl    text;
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

        -- Render queue & artifact state updates
        FOREACH tbl IN ARRAY ARRAY[
          'clip_render_jobs',
          'clips',
          'clip_exports',
          'cup_vods'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT SELECT, UPDATE ON TABLE public.%I TO %I',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        -- Read-only render presets, persistent asset metadata, slur rules (S8-10), and competition context
        FOREACH tbl IN ARRAY ARRAY[
          'clip_render_presets',
          'clip_hud_assets',
          'maps',
          'competitions',
          'cup_matches',
          'cup_match_games',
          'slur_rules',
          'slur_allowlist'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', tbl, v_user);
          END IF;
        END LOOP;

        -- Column-level SELECT on matches (demo key & filename only; never raw_json or admin_note)
        IF to_regclass('public.matches') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT (id, demo_r2_key, demo_filename) ON TABLE public.matches TO %I',
            v_user
          );
        END IF;

        -- Minimal player display-name columns for stitched cup VOD title cards
        IF to_regclass('public.players') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT (steam_id, latest_name, latest_name_raw) ON TABLE public.players TO %I',
            v_user
          );
        END IF;

        IF to_regclass('public.player_profiles') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT (steam_id, preferred_name_clean, preferred_name_raw) ON TABLE public.player_profiles TO %I',
            v_user
          );
        END IF;

        IF to_regclass('public.steam_player_summaries') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT (steam_id, persona_name) ON TABLE public.steam_player_summaries TO %I',
            v_user
          );
        END IF;

        IF to_regclass('public.player_moderation') IS NOT NULL THEN
          EXECUTE format(
            'GRANT SELECT (steam_id, obscure_name, display_name_override) ON TABLE public.player_moderation TO %I',
            v_user
          );
        END IF;

        IF to_regclass('public.player_client_settings') IS NOT NULL THEN
          EXECUTE format(
            'REVOKE ALL ON TABLE public.player_client_settings FROM %I',
            v_user
          );
        END IF;

        -- RLS policies allowing clip-renderer operational access on RLS-enabled clip & VOD tables
        FOREACH tbl IN ARRAY ARRAY[
          'clips',
          'clip_exports',
          'clip_render_jobs',
          'cup_vods'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_clip_renderer_all', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR ALL TO %I USING (true) WITH CHECK (true)',
              tbl || '_clip_renderer_all',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        FOREACH tbl IN ARRAY ARRAY[
          'competitions',
          'cup_matches',
          'cup_match_games',
          'player_profiles'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_clip_renderer_select', tbl);
            EXECUTE format(
              'CREATE POLICY %I ON public.%I FOR SELECT TO %I USING (true)',
              tbl || '_clip_renderer_select',
              tbl,
              v_user
            );
          END IF;
        END LOOP;
      END
      $$;
    `);

    await client.query("COMMIT");
    console.log(
      `[db] Clip-renderer role "${role}" ensured with least-privilege render queue access.`,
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
  ensureClipRendererRole()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to ensure clip-renderer database role:", err);
      process.exit(1);
    });
}
