import {
  integer,
  numeric,
  pgTable,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core"

/**
 * The count of successful MCP queries of Workspace content for each hour and
 * place, for the map of the operator console
 * (`console_read.mcp_query_places`, CTX-2167). It holds no user, no
 * organization, no key, no address and no query text. Only hosted production
 * writes it (`src/mcp/query-places.ts`). The place columns are those of
 * `user_last_sign_in`, and they are all null for a query with no place.
 */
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
