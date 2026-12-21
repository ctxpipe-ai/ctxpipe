import { randomBytes } from "node:crypto"

import { and, eq, inArray, lt, lte, sql } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import {
  agentSandboxPoolTasks,
  agentSandboxWaits,
} from "../db/schema/agent_sandbox_pool.js"
import { generateObjectId } from "../lib/id.js"

/**
 * The rows of the pool of the nitro sandbox provider (ADR-082, decision 2).
 * The rows hold no organization, so each statement is a short statement on
 * the system database, outside each org transaction.
 */
export type PoolTask = typeof agentSandboxPoolTasks.$inferSelect

type PoolTaskState = PoolTask["state"]

/**
 * Writes the `starting` rows of the new pool tasks: as many as make the
 * count of `starting` and `ready` rows equal to `poolSize` plus the count
 * of the waits that started after `waitsSince`. The count and the insert
 * hold one transaction-scope advisory lock, so two brokers never start more
 * tasks than the rule allows. Gives the new rows; the caller starts their
 * tasks.
 */
export async function insertStartingPoolTasks(input: {
  poolSize: number
  waitsSince: Date
}): Promise<PoolTask[]> {
  return getSystemDb().transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('agent_sandbox_pool', 0))`,
    )
    const { rows } = await tx.execute<{ missing: number }>(sql`
      select ${input.poolSize}::int
        + (select count(*)::int from ${agentSandboxWaits} where ${agentSandboxWaits.createdAt} > ${input.waitsSince})
        - (select count(*)::int from ${agentSandboxPoolTasks} where ${agentSandboxPoolTasks.state} in ('starting', 'ready'))
        as missing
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
export async function admitPoolTask(id: string): Promise<void> {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ state: "ready" })
    .where(
      and(
        eq(agentSandboxPoolTasks.id, id),
        eq(agentSandboxPoolTasks.state, "starting"),
      ),
    )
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
  urlsEndAfter: Date
  waitId: string | undefined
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
        claimedAt: sql`now()`,
      })
      .where(eq(t.id, sql`(${ready})`))
      .returning()
    if (claimed && input.waitId)
      await tx
        .delete(agentSandboxWaits)
        .where(eq(agentSandboxWaits.id, input.waitId))
    return claimed ?? null
  })
}

/**
 * The lease of the broker that cleans up a `failing` row. Its end is also
 * its token: each cleanup statement names it, so a broker whose lease ended
 * changes nothing. The end is cut to milliseconds, as a JavaScript date.
 */
const cleanupLease = sql`date_trunc('milliseconds', now() + interval '2 minutes')`

/** The `failing` row while the caller holds the lease that ends at `lease`. */
function underLease(id: string, lease: Date) {
  return and(
    eq(agentSandboxPoolTasks.id, id),
    eq(agentSandboxPoolTasks.state, "failing"),
    eq(agentSandboxPoolTasks.cleanupUntil, lease),
  )
}

/**
 * Records the end of a handoff that succeeded. Gives false when the row is
 * no longer claimed: then a sweep failed the session first.
 */
export async function markPoolTaskHandedOff(id: string): Promise<boolean> {
  const marked = await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ handedOffAt: sql`now()` })
    .where(
      and(
        eq(agentSandboxPoolTasks.id, id),
        eq(agentSandboxPoolTasks.state, "claimed"),
      ),
    )
    .returning({ id: agentSandboxPoolTasks.id })
  return marked.length === 1
}

/**
 * Moves a claimed row to `failing`, with the cleanup lease of the caller.
 * Only one broker wins the move, and only that broker cleans up the session.
 * Gives the row, or null when another broker won.
 */
export async function markPoolTaskFailing(
  id: string,
): Promise<PoolTask | null> {
  const [moved] = await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ state: "failing", cleanupUntil: cleanupLease })
    .where(
      and(
        eq(agentSandboxPoolTasks.id, id),
        eq(agentSandboxPoolTasks.state, "claimed"),
      ),
    )
    .returning()
  return moved ?? null
}

/**
 * Takes the cleanup lease of a `failing` row whose last lease ended: after
 * a failed cleanup, or after the crash of the broker that cleaned up. Only
 * one broker wins it. Gives the row as it is now, or null.
 */
export async function takePoolTaskCleanup(
  id: string,
): Promise<PoolTask | null> {
  const [taken] = await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ cleanupUntil: cleanupLease })
    .where(
      and(
        eq(agentSandboxPoolTasks.id, id),
        eq(agentSandboxPoolTasks.state, "failing"),
        lte(agentSandboxPoolTasks.cleanupUntil, sql`now()`),
      ),
    )
    .returning()
  return taken ?? null
}

/** Records a cleanup step that succeeded, under the lease of the caller. */
export async function recordPoolTaskCleaned(
  id: string,
  lease: Date,
  step: PoolTask["cleaned"][number],
): Promise<void> {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({
      cleaned: sql`array_append(${agentSandboxPoolTasks.cleaned}, ${step})`,
    })
    .where(underLease(id, lease))
}

/** Ends the lease of the caller, so the next sweep tries again. */
export async function releasePoolTaskCleanup(
  id: string,
  lease: Date,
): Promise<void> {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ cleanupUntil: sql`now()` })
    .where(underLease(id, lease))
}

/** Deletes a cleaned-up row, under the lease of the caller. */
export async function deleteCleanedPoolTask(
  id: string,
  lease: Date,
): Promise<void> {
  await getSystemDb().delete(agentSandboxPoolTasks).where(underLease(id, lease))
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

/** A session that found the pool empty: the pool loop starts a task for it. */
export async function addPoolWait(): Promise<string> {
  const id = generateObjectId("apw")
  await getSystemDb().insert(agentSandboxWaits).values({ id })
  return id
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
