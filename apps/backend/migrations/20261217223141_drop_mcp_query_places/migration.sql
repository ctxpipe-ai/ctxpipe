-- An earlier migrate made a view of the console role on this table (CTX-2167).
-- Drizzle does not know the view, so it goes first. IF EXISTS: a database can
-- have neither, for example the preview database of an earlier version.
DROP VIEW IF EXISTS "console_read"."mcp_query_places";--> statement-breakpoint
DROP TABLE IF EXISTS "mcp_query_places";
