CREATE TABLE "organization_model_costs" (
	"org_id" text,
	"hour" timestamp with time zone,
	"stage" text,
	"writer" text,
	"cost_usd" double precision NOT NULL,
	CONSTRAINT "organization_model_costs_pkey" PRIMARY KEY("org_id","hour","stage","writer")
);
--> statement-breakpoint
ALTER TABLE "organization_model_costs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_model_costs" ADD CONSTRAINT "organization_model_costs_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "org_isolation" ON "organization_model_costs" AS PERMISSIVE FOR ALL TO public USING ("organization_model_costs"."org_id" = current_setting('app.organization_id', true)) WITH CHECK ("organization_model_costs"."org_id" = current_setting('app.organization_id', true));