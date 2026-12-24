ALTER TABLE "crm_intake_outbox" DROP CONSTRAINT "crm_intake_outbox_user_id_key";--> statement-breakpoint
ALTER TABLE "crm_intake_outbox" ADD COLUMN "occurred_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "crm_intake_outbox_user_id_source_idx" ON "crm_intake_outbox" ("user_id","source");