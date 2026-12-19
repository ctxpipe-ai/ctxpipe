CREATE TABLE "organization_classifications" (
	"organization_id" text PRIMARY KEY,
	"benchmark" boolean DEFAULT false NOT NULL,
	"override" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_classifications_override" CHECK ("override" in ('customer', 'internal', 'test'))
);
--> statement-breakpoint
CREATE TABLE "user_classifications" (
	"user_id" text PRIMARY KEY,
	"override" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_classifications_override" CHECK ("override" in ('customer', 'internal', 'test'))
);
--> statement-breakpoint
ALTER TABLE "crm_intake_outbox" ADD COLUMN "crm_internal" boolean;--> statement-breakpoint
ALTER TABLE "crm_intake_outbox" ADD COLUMN "classification_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_classifications" ADD CONSTRAINT "organization_classifications_AgveK6qmbEja_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_classifications" ADD CONSTRAINT "user_classifications_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;