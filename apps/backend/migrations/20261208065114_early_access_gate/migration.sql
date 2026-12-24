CREATE TABLE "early_access_invite_redemptions" (
	"invite_id" text PRIMARY KEY,
	"user_id" text NOT NULL UNIQUE,
	"redeemed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "crm_intake_outbox" ADD COLUMN "source" text DEFAULT 'app-signup' NOT NULL;--> statement-breakpoint
ALTER TABLE "crm_intake_outbox" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "crm_intake_outbox_waitlist_email_idx" ON "crm_intake_outbox" (("payload"->>'email')) WHERE "source" = 'app-waitlist' and "sent_at" is null and "failed_at" is null;