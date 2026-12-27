ALTER TABLE "agent_sandbox_pool_tasks" ADD COLUMN "ingest" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_sandbox_waits" ADD COLUMN "ingest" boolean DEFAULT false NOT NULL;