import { randomBytes } from "node:crypto"

import {
  and,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm"

import { getOrgDb, getSystemDb } from "../db/client.js"
import {
  agentSandboxPoolTasks,
  agentSandboxWaits,
} from "../db/schema/agent_sandbox_pool.js"
import { sandboxChannels } from "../db/schema/sandbox-channels.js"
import { generateObjectId } from "../lib/id.js"

/**
 * The rows of the pool of the nitro sandbox provider (ADR-082, decision 2).
 * The rows hold no organization, so each statement is a short statement on
 * the system database, outside each org transaction. Only
 * `markPoolSessionRecorded` runs in one: the transaction of the sandbox row.
 */
export type PoolTask = typeof agentSandboxPoolTasks.$inferSelect

type PoolTaskState = PoolTask["state"]

/** The transaction-scope lock of each count that an insert depends on. */
const poolLock = sql`select pg_advisory_xact_lock(hashtextextended('agent_sandbox_pool', 0))`

/**
 * Writes the `starting` rows of the new pool tasks: as many as make the
 * count of `starting` and `ready` rows equal to `poolSize` plus the count
 * of the waits that started after `waitsSince`, but never more than `limit`
 * rows of all states: the task of a `failing` row can still run. The count
 * and the insert hold the pool lock, so two brokers never start more tasks
 * than the rule allows.
 * Gives the new rows; the caller starts their tasks.
 */
export async function insertStartingPoolTasks(input: {
  poolSize: number
  limit: number
  waitsSince: Date
}): Promise<PoolTask[]> {
  return getSystemDb().transaction(async (tx) => {
    await tx.execute(poolLock)
    const { rows } = await tx.execute<{ missing: number }>(sql`
      select least(
        ${input.poolSize}::int
          + (select count(*)::int from ${agentSandboxWaits} where ${agentSandboxWaits.createdAt} > ${input.waitsSince})
          - count(*) filter (where ${agentSandboxPoolTasks.state} in ('starting', 'ready'))::int,
        ${input.limit}::int - count(*)::int
      ) as missing
      from ${agentSandboxPoolTasks}
    `)
    const missing = rows[0]?.missing ?? 0
    if (missing <= 0) return []
    return tx
      .insert(agentSandboxPoolTasks)
      .values(
        Array.from({ length: missing }, () => ({
          id: generateObjectId("apt"),
          taskKey: randomBytes(16).toString("hex"),
          state: "starting" as const,
        })),
      )
      .returning()
  })
}

/** Records the task of a `starting` row and the end of its URLs. */
export async function recordPoolTaskStart(input: {
  id: string
  taskArn: string
  urlExpiresAt: Date
}): Promise<void> {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ taskArn: input.taskArn, urlExpiresAt: input.urlExpiresAt })
    .where(
      and(
        eq(agentSandboxPoolTasks.id, input.id),
        eq(agentSandboxPoolTasks.state, "starting"),
      ),
    )
}

export async function listPoolTasks(
  states: PoolTaskState[],
): Promise<PoolTask[]> {
  return getSystemDb()
    .select()
    .from(agentSandboxPoolTasks)
    .where(inArray(agentSandboxPoolTasks.state, states))
}

/** The admission: a `starting` row goes to `ready`. */
export async function admitPoolTask(id: string): Promise<boolean> {
  const admitted = await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ state: "ready" })
    .where(
      and(
        eq(agentSandboxPoolTasks.id, id),
        eq(agentSandboxPoolTasks.state, "starting"),
      ),
    )
    .returning({ id: agentSandboxPoolTasks.id })
  return admitted.length > 0
}

/**
 * Deletes the row while it is in `state`. Gives false when no row matched:
 * then another broker changed or deleted it first.
 */
export async function deletePoolTask(
  id: string,
  state: PoolTaskState,
): Promise<boolean> {
  const deleted = await getSystemDb()
    .delete(agentSandboxPoolTasks)
    .where(
      and(
        eq(agentSandboxPoolTasks.id, id),
        eq(agentSandboxPoolTasks.state, state),
      ),
    )
    .returning({ id: agentSandboxPoolTasks.id })
  return deleted.length === 1
}

/**
 * The claim: one statement that only one broker can win. `skip locked`
 * passes over a row that a parallel claim holds, and the scalar subquery
 * runs once. Only a `ready` row whose URLs end after `urlsEndAfter` matches.
 * The claim deletes the wait of its session in the same transaction, so
 * that the pool loop stops counting the session as waiting.
 */
export async function claimPoolTask(input: {
  sessionId: string
  ingest: boolean
  urlsEndAfter: Date
  waitId: string
}): Promise<PoolTask | null> {
  const t = agentSandboxPoolTasks
  return getSystemDb().transaction(async (tx) => {
    const ready = tx
      .select({ id: t.id })
      .from(t)
      .where(
        and(
          eq(t.state, "ready"),
          sql`${t.urlExpiresAt} > ${input.urlsEndAfter}`,
        ),
      )
      .orderBy(t.startedAt)
      .limit(1)
      .for("update", { skipLocked: true })
    const [claimed] = await tx
      .update(t)
      .set({
        state: "claimed",
        sessionId: input.sessionId,
        ingest: input.ingest,
        claimedAt: sql`now()`,
      })
      .where(eq(t.id, sql`(${ready})`))
      .returning()
    if (claimed)
      await tx
        .delete(agentSandboxWaits)
        .where(eq(agentSandboxWaits.id, input.waitId))
    return claimed ?? null
  })
}

/**
 * Records the end of a handoff that succeeded, only before the handoff
 * deadline of the database clock. The row lock comes first, in its own
 * statement, so the check reads the clock after a wait for that lock.
 * Gives false when the row is no longer claimed or the deadline passed:
 * then the sweep fails the session.
 */
export async function markPoolTaskHandedOff(
  id: string,
  handoffMs: number,
): Promise<boolean> {
  const t = agentSandboxPoolTasks
  return getSystemDb().transaction(async (tx) => {
    await tx.select({ id: t.id }).from(t).where(eq(t.id, id)).for("update")
    const marked = await tx
      .update(t)
      .set({ handedOffAt: sql`clock_timestamp()` })
      .where(
        and(eq(t.id, id), eq(t.state, "claimed"), beforeDeadline(handoffMs)),
      )
      .returning({ id: t.id })
    return marked.length === 1
  })
}

/**
 * The claim is younger than `handoffMs` on the database clock. The clock of
 * the check, not of the statement start: a statement that waited for a row
 * lock checks the time when it has the lock.
 */
function beforeDeadline(handoffMs: number) {
  return sql`${agentSandboxPoolTasks.claimedAt} > clock_timestamp() - make_interval(secs => ${handoffMs / 1000})`
}

/**
 * True while the row is claimed and its handoff deadline did not pass on
 * the database clock: the last check before the config write.
 */
export async function isClaimOpen(
  id: string,
  handoffMs: number,
): Promise<boolean> {
  const t = agentSandboxPoolTasks
  const [row] = await getSystemDb()
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.id, id), eq(t.state, "claimed"), beforeDeadline(handoffMs)))
  return row !== undefined
}

/**
 * Records that a sandbox row names the session. It runs in the org
 * transaction that writes that row, so both commit together: the sweep reads
 * no sandbox row, because row-level security hides them from it.
 */
export async function markPoolSessionRecorded(
  sessionId: string,
): Promise<void> {
  const t = agentSandboxPoolTasks
  await getOrgDb()
    .update(t)
    .set({ recordedAt: sql`now()` })
    .where(and(eq(t.sessionId, sessionId), isNull(t.recordedAt)))
}

/**
 * Moves a claimed row to `failing`. Only one broker wins the move. With
 * `handoffMs`, only a row with no handoff record whose handoff deadline
 * passed on the database clock moves. With `unrecorded`, only a row whose
 * session no sandbox row named moves. With `configSettlesMs`, the row stays
 * that long after its cleanup, for a config write whose result is not
 * known. Gives the row, or null when it did not move.
 */
export async function markPoolTaskFailing(
  id: string,
  input: {
    handoffMs?: number
    unrecorded?: boolean
    configSettlesMs?: number
  } = {},
): Promise<PoolTask | null> {
  const t = agentSandboxPoolTasks
  const [moved] = await getSystemDb()
    .update(t)
    .set({
      state: "failing",
      configSettlesAt:
        input.configSettlesMs === undefined
          ? undefined
          : sql`clock_timestamp() + make_interval(secs => ${input.configSettlesMs / 1000})`,
    })
    .where(
      and(
        eq(t.id, id),
        eq(t.state, "claimed"),
        input.handoffMs === undefined
          ? undefined
          : and(isNull(t.handedOffAt), not(beforeDeadline(input.handoffMs))),
        input.unrecorded ? isNull(t.recordedAt) : undefined,
      ),
    )
    .returning()
  return moved ?? null
}

/**
 * Deletes a cleaned-up `failing` row, but not before its config settles.
 * Gives false when the row stays.
 */
export async function deleteCleanedPoolTask(id: string): Promise<boolean> {
  const t = agentSandboxPoolTasks
  const deleted = await getSystemDb()
    .delete(t)
    .where(
      and(
        eq(t.id, id),
        eq(t.state, "failing"),
        or(
          isNull(t.configSettlesAt),
          lte(t.configSettlesAt, sql`clock_timestamp()`),
        ),
      ),
    )
    .returning({ id: t.id })
  return deleted.length === 1
}

/** The row while it is `failing`, or null. */
export async function failingPoolTask(id: string): Promise<PoolTask | null> {
  const [row] = await getSystemDb()
    .select()
    .from(agentSandboxPoolTasks)
    .where(
      and(
        eq(agentSandboxPoolTasks.id, id),
        eq(agentSandboxPoolTasks.state, "failing"),
      ),
    )
  return row ?? null
}

export async function claimedPoolTask(
  sessionId: string,
): Promise<PoolTask | null> {
  const [row] = await getSystemDb()
    .select()
    .from(agentSandboxPoolTasks)
    .where(
      and(
        eq(agentSandboxPoolTasks.sessionId, sessionId),
        eq(agentSandboxPoolTasks.state, "claimed"),
      ),
    )
  return row ?? null
}

/**
 * Gives a session its place under the limit of agent tasks: the pool loop
 * starts a task for it. A place is a `claimed` or `failing` task, or a wait
 * that started after `waitsSince`. Gives null when all sessions hold `limit` places, or
 * when an ingest session finds `ingestLimit` ingest places in use. The
 * count and the insert hold the pool lock, so two brokers never give more
 * places than there are.
 */
export async function addPoolWait(input: {
  ingest: boolean
  limit: number
  ingestLimit: number
  waitsSince: Date
}): Promise<string | null> {
  return getSystemDb().transaction(async (tx) => {
    await tx.execute(poolLock)
    const { rows } = await tx.execute<{ total: number; ingest: number }>(sql`
      select count(*)::int as total,
        count(*) filter (where place.ingest)::int as ingest
      from (
        select ${agentSandboxWaits.ingest} as ingest from ${agentSandboxWaits}
        where ${agentSandboxWaits.createdAt} > ${input.waitsSince}
        union all
        select ${agentSandboxPoolTasks.ingest} from ${agentSandboxPoolTasks}
        where ${agentSandboxPoolTasks.state} in ('claimed', 'failing')
      ) place
    `)
    const used = rows[0] ?? { total: 0, ingest: 0 }
    if (
      used.total >= input.limit ||
      (input.ingest && used.ingest >= input.ingestLimit)
    )
      return null
    const id = generateObjectId("apw")
    await tx.insert(agentSandboxWaits).values({ id, ingest: input.ingest })
    return id
  })
}

export async function deletePoolWait(id: string): Promise<void> {
  await getSystemDb()
    .delete(agentSandboxWaits)
    .where(eq(agentSandboxWaits.id, id))
}

/** Deletes the waits of sessions that stopped without their delete. */
export async function deletePoolWaitsBefore(before: Date): Promise<void> {
  await getSystemDb()
    .delete(agentSandboxWaits)
    .where(lt(agentSandboxWaits.createdAt, before))
}

/**
 * Deletes the channel rows made before `before` whose session has no task: the
 * broker stopped before its claim. `before` must leave time for a claim.
 */
export async function deleteUnclaimedChannels(before: Date): Promise<void> {
  const db = getSystemDb()
  await db
    .delete(sandboxChannels)
    .where(
      and(
        lt(sandboxChannels.createdAt, before),
        notExists(
          db
            .select({ id: agentSandboxPoolTasks.id })
            .from(agentSandboxPoolTasks)
            .where(
              eq(agentSandboxPoolTasks.sessionId, sandboxChannels.sessionId),
            ),
        ),
      ),
    )
}
