CREATE TABLE "sandbox_channels" (
	"session_id" text PRIMARY KEY,
	"holder" text NOT NULL,
	"holder_mac" text NOT NULL,
	"first_poll_at" timestamp with time zone
);
