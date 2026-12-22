CREATE TABLE IF NOT EXISTS "r2_usage_snapshots" (
	"id" serial PRIMARY KEY NOT NULL,
	"measured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"total_bytes" bigint NOT NULL,
	"object_count" integer NOT NULL,
	"breakdown_json" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "r2_usage_snapshots_measured_at_idx" ON "r2_usage_snapshots" USING btree ("measured_at");
