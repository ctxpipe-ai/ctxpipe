CREATE TABLE "organization_mcp_queries" (
	"org_id" text,
	"hour" timestamp with time zone,
	"queries" integer NOT NULL,
	CONSTRAINT "organization_mcp_queries_pkey" PRIMARY KEY("org_id","hour")
);
--> statement-breakpoint
ALTER TABLE "organization_mcp_queries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_mcp_queries" ADD CONSTRAINT "organization_mcp_queries_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "org_isolation" ON "organization_mcp_queries" AS PERMISSIVE FOR ALL TO public USING ("organization_mcp_queries"."org_id" = current_setting('app.organization_id', true)) WITH CHECK ("organization_mcp_queries"."org_id" = current_setting('app.organization_id', true));