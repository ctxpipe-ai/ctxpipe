CREATE TABLE "account_links" (
	"user_id" text PRIMARY KEY,
	"primary_user_id" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_links_not_self" CHECK ("user_id" <> "primary_user_id")
);
--> statement-breakpoint
ALTER TABLE "crm_intake_outbox" ADD COLUMN "crm_account_ids" text[];--> statement-breakpoint
ALTER TABLE "crm_intake_outbox" ADD COLUMN "account_links_due_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "account_links_primary_user_id_idx" ON "account_links" ("primary_user_id");--> statement-breakpoint
ALTER TABLE "account_links" ADD CONSTRAINT "account_links_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_links" ADD CONSTRAINT "account_links_primary_user_id_users_id_fkey" FOREIGN KEY ("primary_user_id") REFERENCES "users"("id") ON DELETE CASCADE;