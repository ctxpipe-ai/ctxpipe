import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * The pool tasks of the nitro sandbox provider (ADR-082, decision 2): one
 * row for each agent task that the broker started. A row holds no
 * organization, repository or credential: a pool task is blank until its
 * claim, and a claimed row names only its session and the name of the run
 * vault of that session.
 *
 * - `starting`: the broker wrote the row at its `RunTask` call.
 * - `ready`: ECS shows the task `RUNNING`, and its container has no exit
 *   code (the admission).
 * - `claimed`: one session took the task. It never goes back to the pool.
 * - `failing`: a broker fails or ends the session of the task. The row
 *   keeps the name of the run vault until the broker deleted the config and
 *   the vault, so the sweep tries again after a failure. `cleanupUntil` is
 *   the lease of the broker that cleans up: no other broker cleans up the
 *   row before it ends.
 *
 * Each stop of an unclaimed task deletes its row.
 */
export const agentSandboxPoolTasks = pgTable("agent_sandbox_pool_tasks", {
  id: text("id").primaryKey(),
  /**
   * 32 random hex characters: the prefix of the S3 keys of the task, and
   * the `clientToken` of its hosted `RunTask` call.
   */
  taskKey: text("task_key").notNull().unique(),
  state: text("state", {
    enum: ["starting", "ready", "claimed", "failing"],
  }).notNull(),
  /** Null until `RunTask` answers. */
  taskArn: text("task_arn").unique(),
  startedAt: timestamp("started_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
  /** The end of the presigned URLs of the task. Null until `RunTask` answers. */
  urlExpiresAt: timestamp("url_expires_at", {
    withTimezone: true,
    mode: "date",
  }),
  sessionId: text("session_id").unique(),
  vaultName: text("vault_name"),
  claimedAt: timestamp("claimed_at", { withTimezone: true, mode: "date" }),
  /** The end of the lease of the cleanup of a `failing` row. */
  cleanupUntil: timestamp("cleanup_until", {
    withTimezone: true,
    mode: "date",
  }),
})

/**
 * The sessions that wait for a pool task. The pool loop starts one task for
 * each of them, on top of the pool size. A session deletes its row when it
 * has its task or stops its wait.
 */
export const agentSandboxWaits = pgTable("agent_sandbox_waits", {
  id: text("id").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
})
