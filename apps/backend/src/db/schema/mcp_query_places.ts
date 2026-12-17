import {
  integer,
  numeric,
  pgTable,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core"

/** No code reads or writes this table: the next pull request of CTX-2167 drops it. */
export const mcpQueryPlaces = pgTable(
  "mcp_query_places",
  {
    hour: timestamp("hour", { withTimezone: true, mode: "date" }).notNull(),
    /** ISO 3166-1 alpha-2. */
    country: varchar("country", { length: 2 }),
    city: varchar("city", { length: 100 }),
    latitude: numeric("latitude", { precision: 3, scale: 1, mode: "number" }),
    longitude: numeric("longitude", { precision: 4, scale: 1, mode: "number" }),
    queries: integer("queries").notNull(),
  },
  (t) => [
    // Nulls are equal here, so that the queries with no place share one row.
    unique("mcp_query_places_hour_place_key")
      .on(t.hour, t.country, t.city, t.latitude, t.longitude)
      .nullsNotDistinct(),
  ],
)
