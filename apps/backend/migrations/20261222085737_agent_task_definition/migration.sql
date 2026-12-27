ALTER TABLE "agent_sandbox_pool_tasks" ADD COLUMN "task_definition" text;--> statement-breakpoint
ALTER TABLE "agent_sandbox_waits" ADD COLUMN "task_definition" text;