import { randomBytes } from "node:crypto"

import { and, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm"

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

/** The end of the lease of the broker that cleans up a `failing` row. */
const cleanupLease = sql`now() + interval '2 minutes'`

type CleanupStep = PoolTask["cleaned"][number]

/** The `failing` row while the broker with `token` holds its lease. */
function underLease(id: string, token: string) {
  return and(
    eq(agentSandboxPoolTasks.id, id),
    eq(agentSandboxPoolTasks.state, "failing"),
    eq(agentSandboxPoolTasks.cleanupToken, token),
  )
}

/**
 * Records the end of a handoff that succeeded, only before the handoff
 * deadline of the database clock. Gives false when the row is no longer
 * claimed or the deadline passed: then the sweep fails the session.
 */
export async function markPoolTaskHandedOff(
  id: string,
  handoffMs: number,
): Promise<boolean> {
  const t = agentSandboxPoolTasks
  const marked = await getSystemDb()
    .update(t)
    .set({ handedOffAt: sql`now()` })
    .where(
      and(
        eq(t.id, id),
        eq(t.state, "claimed"),
        sql`${t.claimedAt} > now() - make_interval(secs => ${handoffMs / 1000})`,
      ),
    )
    .returning({ id: t.id })
  return marked.length === 1
}

/**
 * Moves a claimed row to `failing`, with the cleanup lease of the broker
 * with `token`. Only one broker wins the move, and only that broker cleans
 * up the session. `cleaned` names the steps that the broker did already.
 * With `handoffMs`, only a row with no handoff record whose handoff
 * deadline passed on the database clock moves. A retry of the statement by
 * the same broker gets the row again. Gives the row, or null when the row
 * did not move.
 */
export async function markPoolTaskFailing(
  id: string,
  input: { token: string; cleaned?: CleanupStep[]; handoffMs?: number },
): Promise<PoolTask | null> {
  const t = agentSandboxPoolTasks
  const [moved] = await getSystemDb()
    .update(t)
    .set({
      state: "failing",
      cleanupUntil: cleanupLease,
      cleanupToken: input.token,
      cleaned: input.cleaned ?? [],
    })
    .where(
      and(
        eq(t.id, id),
        or(
          and(
            eq(t.state, "claimed"),
            input.handoffMs === undefined
              ? undefined
              : and(
                  isNull(t.handedOffAt),
                  sql`${t.claimedAt} <= now() - make_interval(secs => ${input.handoffMs / 1000})`,
                ),
          ),
          and(eq(t.state, "failing"), eq(t.cleanupToken, input.token)),
        ),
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
  token: string,
): Promise<PoolTask | null> {
  const t = agentSandboxPoolTasks
  const [taken] = await getSystemDb()
    .update(t)
    .set({ cleanupUntil: cleanupLease, cleanupToken: token })
    .where(
      and(
        eq(t.id, id),
        eq(t.state, "failing"),
        or(lte(t.cleanupUntil, sql`now()`), eq(t.cleanupToken, token)),
      ),
    )
    .returning()
  return taken ?? null
}

/**
 * Records the vault delete of a `failing` row. It needs no lease: each
 * broker may revoke the vault of a failed session at any time.
 */
export async function recordPoolTaskVaultRevoked(id: string): Promise<void> {
  const t = agentSandboxPoolTasks
  await getSystemDb()
    .update(t)
    .set({ cleaned: sql`array_append(${t.cleaned}, 'vault')` })
    .where(
      and(
        eq(t.id, id),
        eq(t.state, "failing"),
        sql`not ('vault' = any(${t.cleaned}))`,
      ),
    )
}

/** The `failing` rows whose vault delete has no record. */
export async function listUnrevokedPoolTasks(): Promise<PoolTask[]> {
  const t = agentSandboxPoolTasks
  return getSystemDb()
    .select()
    .from(t)
    .where(and(eq(t.state, "failing"), sql`not ('vault' = any(${t.cleaned}))`))
}

/** True while the row exists, in any state. */
export async function poolTaskExists(id: string): Promise<boolean> {
  const [row] = await getSystemDb()
    .select({ id: agentSandboxPoolTasks.id })
    .from(agentSandboxPoolTasks)
    .where(eq(agentSandboxPoolTasks.id, id))
  return row !== undefined
}

/**
 * Records a cleanup step that succeeded, under the lease of the broker with
 * `token`. Gives false when that broker no longer holds the lease.
 */
export async function recordPoolTaskCleaned(
  id: string,
  token: string,
  step: CleanupStep,
): Promise<boolean> {
  const t = agentSandboxPoolTasks
  const recorded = await getSystemDb()
    .update(t)
    .set({ cleaned: sql`array_append(${t.cleaned}, ${step})` })
    .where(and(underLease(id, token), sql`now() < ${t.cleanupUntil}`))
    .returning({ id: t.id })
  return recorded.length === 1
}

/** Ends the lease of the broker with `token`, so the next sweep tries again. */
export async function releasePoolTaskCleanup(
  id: string,
  token: string,
): Promise<void> {
  await getSystemDb()
    .update(agentSandboxPoolTasks)
    .set({ cleanupUntil: sql`now()` })
    .where(underLease(id, token))
}

/**
 * Deletes a cleaned-up row, under the lease of the broker with `token`, and
 * only when its vault delete has a record. Gives false when no row went.
 */
export async function deleteCleanedPoolTask(
  id: string,
  token: string,
): Promise<boolean> {
  const t = agentSandboxPoolTasks
  const deleted = await getSystemDb()
    .delete(t)
    .where(and(underLease(id, token), sql`'vault' = any(${t.cleaned})`))
    .returning({ id: t.id })
  return deleted.length === 1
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
