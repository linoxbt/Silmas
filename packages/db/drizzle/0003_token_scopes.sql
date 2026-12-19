ALTER TABLE "api_tokens" ALTER COLUMN "scopes" SET DEFAULT '["read","run"]'::jsonb;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_installations" ADD COLUMN "installer_github_id" bigint;--> statement-breakpoint
UPDATE "api_tokens" SET "scopes" = '["read","run","admin"]'::jsonb WHERE "scopes" = '[]'::jsonb;
