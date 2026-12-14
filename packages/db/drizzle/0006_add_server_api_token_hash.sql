ALTER TABLE "servers" ADD COLUMN IF NOT EXISTS "api_token_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "servers_api_token_hash_uidx" ON "servers" USING btree ("api_token_hash");
