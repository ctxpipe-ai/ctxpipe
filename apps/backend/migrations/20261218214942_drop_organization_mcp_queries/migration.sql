-- A rollback can restore the console view. Drizzle does not manage it.
-- Drop the view first. PostgreSQL removes the policy with the table.
DROP VIEW IF EXISTS "console_read"."organization_queries";--> statement-breakpoint
DROP TABLE IF EXISTS "public"."organization_mcp_queries";
