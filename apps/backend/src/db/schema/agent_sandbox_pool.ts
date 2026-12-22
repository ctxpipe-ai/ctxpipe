import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * The pool tasks of the nitro sandbox provider (ADR-082, decision 2): one
 * row for each agent task that the broker started. A row holds no
 * organization, repository or credential: a pool task is blank until its
 * claim, and a claimed row names only its random session. The names of the
 * two vaults of the session come from the session id.
 *
 * - `starting`: the broker wrote the row at its `RunTask` call.
 * - `ready`: ECS shows the task `RUNNING`, and its container has no exit
 *   code (the admission).
 * - `claimed`: one session took the task. It never goes back to the pool.
 *   `handedOffAt` records the end of a handoff that succeeded.
 * - `failing`: a broker fails or ends the session of the task, or stops an
 *   unclaimed task of another release. The row stays until each cleanup step
 *   succeeded, and each sweep runs the steps again until then. Each step is
 *   safe to run twice.
 *
 * Each other stop of an unclaimed task deletes its row.
 */
export const agentSandboxPoolTasks = pgTable("agent_sandbox_pool_tasks", {
  id: text("id").primaryKey(),
  /**
   * 32 random hex characters: the prefix of the S3 keys of the task, and
   * the `clientToken` of its `RunTask` call.
   */
  taskKey: text("task_key").notNull().unique(),
  state: text("state", {
    enum: ["starting", "ready", "claimed", "failing"],
  }).notNull(),
  /**
   * The ARN, with its revision, of the task definition of the broker that
   * wrote the row. Only a broker of the same revision claims the task. Null
   * only in a row of a broker of the version that did not record it: a broker
   * whose revision the task has then writes it.
   */
  taskDefinition: text("task_definition"),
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
  /** The session of the claim is an ingest shard, not a chat. */
  ingest: boolean("ingest").notNull().default(false),
  claimedAt: timestamp("claimed_at", { withTimezone: true, mode: "date" }),
  /** Null until the broker ends the handoff of the claim. */
  handedOffAt: timestamp("handed_off_at", {
    withTimezone: true,
    mode: "date",
  }),
  /**
   * When a sandbox row of an organization first named the session, written
   * in the transaction of that row. Null while the sandbox is created. The
   * sweep asks only the channels of sessions with no record: a short fault of
   * a channel must not end a session in use.
   */
  recordedAt: timestamp("recorded_at", { withTimezone: true, mode: "date" }),
  /**
   * A config write whose result is not known (an abort, a network error, a
   * 5xx) can still land until this time. A `failing` row stays until then,
   * so each sweep deletes such a late config.
   */
  configSettlesAt: timestamp("config_settles_at", {
    withTimezone: true,
    mode: "date",
  }),
})

/**
 * The sessions that wait for a pool task. The pool loop starts one task for
 * each of them, on top of the pool size. A session deletes its row when it
 * has its task or stops its wait. The row is also the place of the session
 * under the limit of agent tasks, until the claim takes that place.
 */
export const agentSandboxWaits = pgTable("agent_sandbox_waits", {
  id: text("id").primaryKey(),
  /** As in the pool tasks: only a broker of this revision starts its task. */
  taskDefinition: text("task_definition"),
  /** The session is an ingest shard, not a chat. */
  ingest: boolean("ingest").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
})
