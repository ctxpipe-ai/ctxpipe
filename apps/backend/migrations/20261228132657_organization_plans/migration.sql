CREATE TABLE "organization_plans" (
	"organization_id" text PRIMARY KEY,
	"billing_ref" text,
	"name" text,
	"source_limit" integer,
	"state" text,
	"as_of" timestamp with time zone NOT NULL,
	CONSTRAINT "organization_plans_name_and_state" CHECK (("name" IS NULL) = ("state" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "organization_plans" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_plans" ADD CONSTRAINT "organization_plans_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "org_isolation" ON "organization_plans" AS PERMISSIVE FOR ALL TO public USING ("organization_plans"."organization_id" = current_setting('app.organization_id', true)) WITH CHECK ("organization_plans"."organization_id" = current_setting('app.organization_id', true));