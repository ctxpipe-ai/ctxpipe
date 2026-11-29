import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { apikeys } from "./auth.js"

/**
 * The rate limit window of each API key (CTX-1760): when the window started,
 * and how many requests the key made in it. `src/auth/api-key-rate-limit.ts`
 * writes it. A key that made no request since this table came has no row.
 */
export const apiKeyRequestWindows = pgTable("api_key_request_windows", {
  apiKeyId: text("api_key_id")
    .primaryKey()
    .references(() => apikeys.id, { onDelete: "cascade" }),
  windowStart: timestamp("window_start", {
    withTimezone: true,
    mode: "date",
  }).notNull(),
  requestCount: integer("request_count").notNull(),
})
