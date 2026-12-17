-- The view of the console role reads the table, so it goes first. Drizzle does
-- not know the view: `provision-console-role.ts` makes it after the migrations.
DROP VIEW IF EXISTS "console_read"."mcp_query_places";--> statement-breakpoint
DROP TABLE "mcp_query_places";
