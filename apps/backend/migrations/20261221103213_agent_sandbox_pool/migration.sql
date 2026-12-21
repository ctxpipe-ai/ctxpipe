CREATE TABLE "agent_sandbox_pool_tasks" (
	"id" text PRIMARY KEY,
	"task_key" text NOT NULL UNIQUE,
	"state" text NOT NULL,
	"task_arn" text UNIQUE,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"url_expires_at" timestamp with time zone,
	"session_id" text UNIQUE,
	"vault_name" text,
	"claimed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "agent_sandbox_waits" (
	"id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_sandbox_pool_tasks_state_idx" ON "agent_sandbox_pool_tasks" ("state");