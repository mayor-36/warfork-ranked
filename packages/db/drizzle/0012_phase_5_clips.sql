-- Phase 5: In-Game Clip Bookmarks, Player Sessions & Automated Demo-to-MP4 Rendering

ALTER TABLE "matches" ADD COLUMN IF NOT EXISTS "clips_processed_at" timestamp with time zone;
CREATE INDEX IF NOT EXISTS "matches_clips_processed_at_idx" ON "matches" USING btree ("clips_processed_at");

CREATE TABLE IF NOT EXISTS "player_sessions" (
  "token_hash" varchar(64) PRIMARY KEY NOT NULL,
  "steam_id" varchar(20) NOT NULL,
  "csrf_token" varchar(64) NOT NULL,
  "ip_address" text,
  "user_agent" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL
);

CREATE INDEX IF NOT EXISTS "player_sessions_steam_id_idx" ON "player_sessions" USING btree ("steam_id");
CREATE INDEX IF NOT EXISTS "player_sessions_expires_at_idx" ON "player_sessions" USING btree ("expires_at");

CREATE TABLE IF NOT EXISTS "clip_permissions" (
  "steam_id" varchar(20) PRIMARY KEY NOT NULL,
  "can_ingame_clip" boolean DEFAULT false NOT NULL,
  "allowed_export_tiers" text[] DEFAULT '{}'::text[] NOT NULL,
  "can_export_any_clip" boolean DEFAULT false NOT NULL,
  "daily_export_limit" integer,
  "note" text,
  "updated_by_steam_id" varchar(20),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "clip_permissions_can_ingame_clip_idx" ON "clip_permissions" USING btree ("can_ingame_clip");

CREATE TABLE IF NOT EXISTS "clip_render_presets" (
  "id" serial PRIMARY KEY NOT NULL,
  "slug" text NOT NULL UNIQUE,
  "name" text NOT NULL,
  "description" text,
  "cfg_content" text NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "updated_by_steam_id" varchar(20),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "clip_hud_assets" (
  "id" serial PRIMARY KEY NOT NULL,
  "filename" text NOT NULL UNIQUE,
  "r2_key" text NOT NULL,
  "size_bytes" integer NOT NULL,
  "sha256" text NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "uploaded_by_steam_id" varchar(20),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "clips" (
  "id" serial PRIMARY KEY NOT NULL,
  "match_id" integer NOT NULL REFERENCES "matches"("id") ON DELETE cascade,
  "clip_key" text NOT NULL UNIQUE,
  "creator_steam_id" varchar(20) NOT NULL,
  "pov_steam_id" varchar(20) NOT NULL,
  "pov_name_raw" text NOT NULL,
  "pov_name_clean" text NOT NULL,
  "opponent_name_raw" text,
  "opponent_name_clean" text,
  "map_name" text NOT NULL,
  "region" text NOT NULL,
  "gametype" text NOT NULL,
  "demo_duration_sec" double precision NOT NULL,
  "fight_start_sec" double precision,
  "marker_sec" double precision NOT NULL,
  "kill_count" integer DEFAULT 1 NOT NULL,
  "markers_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "source" text NOT NULL,
  "primary_weapon" text,
  "captured_kills_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "nearby_events_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "auto_start_sec" double precision NOT NULL,
  "auto_end_sec" double precision NOT NULL,
  "start_sec" double precision NOT NULL,
  "end_sec" double precision NOT NULL,
  "preview_status" text DEFAULT 'queued' NOT NULL,
  "preview_r2_key" text,
  "preview_size_bytes" integer,
  "thumbnail_r2_key" text,
  "take_number" integer DEFAULT 0 NOT NULL,
  "is_hidden" boolean DEFAULT false NOT NULL,
  "hidden_by_steam_id" varchar(20),
  "hidden_at" timestamp with time zone,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "clips_match_id_idx" ON "clips" USING btree ("match_id");
CREATE INDEX IF NOT EXISTS "clips_creator_steam_id_idx" ON "clips" USING btree ("creator_steam_id");
CREATE INDEX IF NOT EXISTS "clips_pov_steam_id_idx" ON "clips" USING btree ("pov_steam_id");
CREATE INDEX IF NOT EXISTS "clips_map_name_idx" ON "clips" USING btree ("map_name");
CREATE INDEX IF NOT EXISTS "clips_region_idx" ON "clips" USING btree ("region");
CREATE INDEX IF NOT EXISTS "clips_created_at_idx" ON "clips" USING btree ("created_at");
CREATE INDEX IF NOT EXISTS "clips_preview_status_created_idx" ON "clips" USING btree ("preview_status", "created_at");

CREATE TABLE IF NOT EXISTS "clip_exports" (
  "id" serial PRIMARY KEY NOT NULL,
  "clip_id" integer NOT NULL REFERENCES "clips"("id") ON DELETE cascade,
  "requested_by_steam_id" varchar(20) NOT NULL,
  "tier" text NOT NULL,
  "preset_id" integer REFERENCES "clip_render_presets"("id") ON DELETE set null,
  "start_sec" double precision NOT NULL,
  "end_sec" double precision NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "r2_key" text,
  "file_size_bytes" integer,
  "error_text" text,
  "expires_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone
);

CREATE INDEX IF NOT EXISTS "clip_exports_clip_id_idx" ON "clip_exports" USING btree ("clip_id");
CREATE INDEX IF NOT EXISTS "clip_exports_requested_by_idx" ON "clip_exports" USING btree ("requested_by_steam_id");
CREATE INDEX IF NOT EXISTS "clip_exports_expires_at_idx" ON "clip_exports" USING btree ("expires_at");

CREATE TABLE IF NOT EXISTS "clip_render_jobs" (
  "id" serial PRIMARY KEY NOT NULL,
  "job_kind" text NOT NULL,
  "clip_id" integer NOT NULL REFERENCES "clips"("id") ON DELETE cascade,
  "export_id" integer REFERENCES "clip_exports"("id") ON DELETE cascade,
  "preset_id" integer REFERENCES "clip_render_presets"("id") ON DELETE set null,
  "tier" text NOT NULL,
  "codec" text NOT NULL,
  "target_max_bytes" integer,
  "start_sec" double precision NOT NULL,
  "end_sec" double precision NOT NULL,
  "priority" integer NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "progress_pct" integer DEFAULT 0 NOT NULL,
  "stage_text" text,
  "requested_by_steam_id" varchar(20),
  "attempts" integer DEFAULT 0 NOT NULL,
  "error_text" text,
  "worker_heartbeat_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone
);

CREATE INDEX IF NOT EXISTS "clip_render_jobs_clip_id_idx" ON "clip_render_jobs" USING btree ("clip_id");
CREATE INDEX IF NOT EXISTS "clip_render_jobs_queue_idx" ON "clip_render_jobs" USING btree ("status", "priority" DESC, "created_at" ASC);
