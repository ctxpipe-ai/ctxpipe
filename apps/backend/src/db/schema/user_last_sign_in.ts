import { numeric, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core"

import { users } from "./auth.js"

/**
 * Each user's last sign-in and last place, for the map of the operator
 * console (`console_read.user_places`). One row per user. A new session
 * replaces the row, and an extended session replaces its place
 * (`src/auth/last-sign-in.ts`). The place is only what Cloudflare's headers
 * give: the country, the city, and the coordinates rounded to 0.1 degree.
 * Each part is null when the request did not give it.
 */
export const userLastSignIn = pgTable("user_last_sign_in", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Null when only an extended session gave the row: the sign-in was before the app kept it. */
  signedInAt: timestamp("signed_in_at", { withTimezone: true, mode: "date" }),
  /** ISO 3166-1 alpha-2. */
  country: varchar("country", { length: 2 }),
  city: varchar("city", { length: 100 }),
  latitude: numeric("latitude", { precision: 3, scale: 1, mode: "number" }),
  longitude: numeric("longitude", { precision: 4, scale: 1, mode: "number" }),
  /**
   * When the place was recorded: at the sign-in, or at a later extension of
   * a session. The default is for a task of the earlier release, which can
   * still add a row during a rollout.
   */
  placeRecordedAt: timestamp("place_recorded_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
})
