import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * The rendezvous of the command channels of the Nitro agent sessions
 * (ADR-082, decision 3). Each row names the backend or worker process that
 * holds the channel of one session: the process that opened it, which gets
 * its polls. A command from another process goes there with one internal
 * hop. The row holds no organization, repository or token: the holder
 * binds a poll to its session by the bearer token that Agent Vault adds,
 * and it keeps that token in memory only.
 */
export const sandboxChannels = pgTable("sandbox_channels", {
  /** The session key of the pool row (random). */
  sessionId: text("session_id").primaryKey(),
  /** `<callback host>:<port>` of the internal hop of the holder. */
  holder: text("holder").notNull(),
  /**
   * An HMAC of the session and the holder with a key from `AUTH_SECRET`. A
   * process sends a command to the holder only when it matches, so a row
   * that another writer changed cannot send a command elsewhere.
   */
  holderMac: text("holder_mac").notNull(),
  /**
   * When the holder took the first channel poll (its own clock). The sweep
   * stops a claimed task with no first poll within 60 s of its claim.
   */
  firstPollAt: timestamp("first_poll_at", {
    withTimezone: true,
    mode: "date",
  }),
})
