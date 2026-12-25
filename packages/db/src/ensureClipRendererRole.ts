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
 * `SELECT` on `clip_render_presets`, `clip_hud_assets`, `maps`, and column-level
 * `SELECT (id, demo_r2_key, demo_filename)` on `matches`. Never grants access to
 * `servers`, `players`, `player_ratings`, `admin_*`, `discord_*`, or session tables.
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
  const client = await pool.connect();

  try {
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

        -- Render queue & artifact state updates
        FOREACH tbl IN ARRAY ARRAY[
          'clip_render_jobs',
          'clips',
          'clip_exports'
        ] LOOP
          IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format(
              'GRANT SELECT, UPDATE ON TABLE public.%I TO %I',
              tbl,
              v_user
            );
          END IF;
        END LOOP;

        -- Read-only render presets and persistent asset metadata
        FOREACH tbl IN ARRAY ARRAY[
          'clip_render_presets',
          'clip_hud_assets',
          'maps'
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

        -- RLS policies allowing clip-renderer operational access on RLS-enabled clip tables
        FOREACH tbl IN ARRAY ARRAY[
          'clips',
          'clip_exports',
          'clip_render_jobs'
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
      END
      $$;
    `);

    await client.query("COMMIT");
    console.log(
      `[db] Clip-renderer role "${role}" ensured with least-privilege render queue access.`,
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
  ensureClipRendererRole()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to ensure clip-renderer database role:", err);
      process.exit(1);
    });
}
