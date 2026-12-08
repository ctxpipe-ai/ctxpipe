import { numeric, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core"

import { users } from "./auth.js"

/**
 * The place of each user's last sign-in, for the map of the operator console
 * (`console_read.user_places`). One row per user, replaced at each new
 * session (`src/auth/last-sign-in.ts`). The place is only what Cloudflare's
 * headers give: the country, the city, and the coordinates rounded to 0.1
 * degree. Each part is null when the request did not give it.
 */
export const userLastSignIn = pgTable("user_last_sign_in", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  signedInAt: timestamp("signed_in_at", {
    withTimezone: true,
    mode: "date",
  }).notNull(),
  /** ISO 3166-1 alpha-2. */
  country: varchar("country", { length: 2 }),
  city: varchar("city", { length: 100 }),
  latitude: numeric("latitude", { precision: 3, scale: 1, mode: "number" }),
  longitude: numeric("longitude", { precision: 4, scale: 1, mode: "number" }),
})
