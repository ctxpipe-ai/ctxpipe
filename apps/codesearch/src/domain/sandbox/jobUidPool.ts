/**
 * The exclusive job uids of the checkout sandbox (ADR-079, decision 2).
 *
 * Each sandboxed process that runs at the same time has its own uid, so that
 * a signal of a job never reaches a process of another scope. The pool has
 * one part for each kind of job, so that one kind cannot starve another:
 *
 * - `scip`: one reserved uid; one SCIP job runs at a time.
 * - `zoekt`: the `zoekt-index` runs.
 * - `astgrep`: the structural searches. One organization gets at most
 *   `perOrg` of them, and a full part refuses the search (HTTP 429).
 *
 * A SCIP job and a `zoekt-index` run wait for a free uid of their part.
 * While a uid is in use, the pool holds the volume lock, so that two tasks on
 * one data volume never use their pools at the same time.
 */

export type SandboxJobKind = "scip" | "zoekt" | "astgrep"

type Part = { first: number; size: number; perOrg?: number }

/** The job uids: from 100000, and no user or group of the image has one. */
export const JOB_UID_PARTS: Record<SandboxJobKind, Part> = {
  scip: { first: 100_000, size: 1 },
  zoekt: { first: 100_010, size: 4 },
  astgrep: { first: 100_100, size: 16, perOrg: 8 },
}

/** Each uid of the pool, for the recovery and the start checks. */
export function jobUids(parts = JOB_UID_PARTS): number[] {
  return Object.values(parts).flatMap(({ first, size }) =>
    Array.from({ length: size }, (_, index) => first + index),
  )
}

/** A structural search found no free uid: the route answers HTTP 429. */
export class JobUidPoolFullError extends Error {
  constructor(kind: SandboxJobKind) {
    super(`no free job uid for ${kind}`)
  }
}

export type JobUidPool = {
  /** A free uid of the part of `kind`, for a job of `orgId`. */
  take(kind: SandboxJobKind, orgId: string): Promise<number>
  /** Gives a uid back, after the reaper and the ownership walk back. */
  give(uid: number): Promise<void>
}

export function createJobUidPool(
  volumeLock: { lock(): Promise<void>; unlock(): Promise<void> },
  parts: Record<SandboxJobKind, Part> = JOB_UID_PARTS,
): JobUidPool {
  // uid -> the organization of its job.
  const inUse = new Map<number, string>()
  const waiters: Array<() => void> = []
  // The lock and unlock calls run one after the other, in order.
  let transition = Promise.resolve()
  let users = 0
  let locked = false

  const enter = () => {
    users += 1
    const step = transition.then(async () => {
      if (!locked) {
        await volumeLock.lock()
        locked = true
      }
    })
    transition = step.catch(() => {})
    return step.catch((error: unknown) => {
      users -= 1
      throw error
    })
  }

  const leave = () => {
    users -= 1
    const step = transition.then(async () => {
      if (locked && users === 0) {
        locked = false
        await volumeLock.unlock()
      }
    })
    transition = step.catch(() => {})
    return step
  }

  const free = (kind: SandboxJobKind, orgId: string): number | undefined => {
    const { first, size, perOrg } = parts[kind]
    const own = [...inUse].filter(
      ([uid, org]) => org === orgId && uid >= first && uid < first + size,
    ).length
    if (perOrg !== undefined && own >= perOrg) return undefined
    for (let uid = first; uid < first + size; uid += 1)
      if (!inUse.has(uid)) return uid
    return undefined
  }

  return {
    async take(kind, orgId) {
      for (;;) {
        const uid = free(kind, orgId)
        if (uid !== undefined) {
          inUse.set(uid, orgId)
          try {
            await enter()
          } catch (error) {
            inUse.delete(uid)
            waiters.shift()?.()
            throw error
          }
          return uid
        }
        if (kind === "astgrep") throw new JobUidPoolFullError(kind)
        await new Promise<void>((resolve) => waiters.push(resolve))
      }
    },
    async give(uid) {
      if (!inUse.delete(uid)) throw new Error(`job uid ${uid} is not in use`)
      await leave()
      // Each waiter checks its part again; the others wait on.
      for (const wake of waiters.splice(0)) wake()
    },
  }
}
