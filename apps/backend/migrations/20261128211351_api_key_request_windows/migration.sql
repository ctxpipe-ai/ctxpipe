CREATE TABLE "api_key_request_windows" (
	"api_key_id" text PRIMARY KEY,
	"window_start" timestamp with time zone NOT NULL,
	"request_count" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_key_request_windows" ADD CONSTRAINT "api_key_request_windows_api_key_id_apikeys_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "apikeys"("id") ON DELETE CASCADE;