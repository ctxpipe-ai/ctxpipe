CREATE TABLE "invitation_email_days" (
	"organization_id" text PRIMARY KEY,
	"day" date NOT NULL,
	"email_count" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "invitation_email_days" ADD CONSTRAINT "invitation_email_days_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;