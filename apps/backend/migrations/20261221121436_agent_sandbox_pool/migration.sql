CREATE TABLE "agent_sandbox_pool_tasks" (
	"id" text PRIMARY KEY,
	"task_key" text NOT NULL UNIQUE,
	"state" text NOT NULL,
	"task_arn" text UNIQUE,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"url_expires_at" timestamp with time zone,
	"session_id" text UNIQUE,
	"claimed_at" timestamp with time zone,
	"handed_off_at" timestamp with time zone,
	"cleanup_until" timestamp with time zone,
	"cleanup_token" text,
	"cleaned" text[] DEFAULT '{}'::text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_sandbox_waits" (
	"id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
