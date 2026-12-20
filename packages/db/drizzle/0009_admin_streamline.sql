ALTER TABLE "servers" ADD COLUMN IF NOT EXISTS "archived_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "servers_archived_at_idx" ON "servers" USING btree ("archived_at");--> statement-breakpoint
ALTER TABLE "live_server_snapshots" DROP CONSTRAINT IF EXISTS "live_server_snapshots_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "live_server_snapshots" ADD CONSTRAINT "live_server_snapshots_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_jobs" DROP CONSTRAINT IF EXISTS "admin_jobs_target_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "admin_jobs" ADD CONSTRAINT "admin_jobs_target_server_id_servers_id_fk" FOREIGN KEY ("target_server_id") REFERENCES "public"."servers"("id") ON DELETE set null ON UPDATE no action;
