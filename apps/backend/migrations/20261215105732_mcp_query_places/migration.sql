CREATE TABLE "mcp_query_places" (
	"hour" timestamp with time zone NOT NULL,
	"country" varchar(2),
	"city" varchar(100),
	"latitude" numeric(3,1),
	"longitude" numeric(4,1),
	"queries" integer NOT NULL,
	CONSTRAINT "mcp_query_places_hour_place_key" UNIQUE NULLS NOT DISTINCT("hour","country","city","latitude","longitude")
);
