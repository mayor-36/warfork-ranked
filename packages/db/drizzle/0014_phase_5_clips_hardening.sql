CREATE UNIQUE INDEX IF NOT EXISTS "clip_render_presets_single_default_uidx" ON "clip_render_presets" ("is_default") WHERE "is_default" = true;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clip_render_jobs_export_id_idx" ON "clip_render_jobs" USING btree ("export_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clips_public_gallery_idx" ON "clips" USING btree ("is_hidden", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clips_primary_weapon_idx" ON "clips" USING btree ("primary_weapon");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clip_exports_status_expires_idx" ON "clip_exports" USING btree ("status", "expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clip_exports_user_created_idx" ON "clip_exports" USING btree ("requested_by_steam_id", "created_at" DESC);
