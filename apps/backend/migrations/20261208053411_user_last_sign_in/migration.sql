CREATE TABLE "user_last_sign_in" (
	"user_id" text PRIMARY KEY,
	"signed_in_at" timestamp with time zone NOT NULL,
	"country" varchar(2),
	"city" varchar(100),
	"latitude" numeric(3,1),
	"longitude" numeric(4,1)
);
--> statement-breakpoint
ALTER TABLE "user_last_sign_in" ADD CONSTRAINT "user_last_sign_in_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;