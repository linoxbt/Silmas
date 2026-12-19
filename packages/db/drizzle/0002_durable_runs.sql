ALTER TABLE "runs" ADD COLUMN "lease_owner" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "heartbeat_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "continuations" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "feedback_finding" ON "feedback" USING btree ("finding_id");--> statement-breakpoint
CREATE INDEX "findings_run" ON "findings" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "runs_org_status" ON "runs" USING btree ("org_id","status");--> statement-breakpoint
CREATE INDEX "runs_status_heartbeat" ON "runs" USING btree ("status","heartbeat_at");--> statement-breakpoint
-- keep the first of any duplicate trials written by a run executed twice, before making them unique
DELETE FROM "trials" t USING "trials" d WHERE t."run_id" = d."run_id" AND t."task_id" = d."task_id" AND t."profile_id" = d."profile_id" AND t."repeat" = d."repeat" AND t."id" > d."id";--> statement-breakpoint
CREATE UNIQUE INDEX "trials_run_task_profile_repeat" ON "trials" USING btree ("run_id","task_id","profile_id","repeat");--> statement-breakpoint
CREATE INDEX "usage_org_created" ON "usage_events" USING btree ("org_id","created_at");