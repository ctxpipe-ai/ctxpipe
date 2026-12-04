/**
 * Fixed, in-memory admission for memory-heavy indexer child processes.
 *
 * This lives at the start of each indexer job, so direct phase API calls
 * and the legacy composer share the same process limit.
 */
import { getIndexerProcessConcurrency } from "./capacityEnv.js"

function createSemaphore(cap: () => number) {
  let active = 0
  const waiters: Array<() => void> = []
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active < cap()) {
        active += 1
      } else {
        // The releasing run hands its place to the next waiter.
        await new Promise<void>((resolve) => waiters.push(resolve))
      }
      try {
        return await fn()
      } finally {
        const next = waiters.shift()
        if (next) next()
        else active = Math.max(0, active - 1)
      }
    },
    reset(): void {
      active = 0
      waiters.length = 0
    },
  }
}

const processSlots = createSemaphore(getIndexerProcessConcurrency)
// A SCIP indexer can reach 2–2.6 GB; two of them beside the service go past
// 80% of a 6 GiB container. The host has two vCPUs, so a second one adds
// little speed. `zoekt-index` can use the other process slots.
const scipIndexerSlots = createSemaphore(() => 1)

export function withIndexerProcessSlot<T>(fn: () => Promise<T>): Promise<T> {
  return processSlots.run(fn)
}

/**
 * A lock with two kinds of holders. Holders of one kind run beside each
 * other; a holder of the other kind waits until none is left. A holder that
 * comes while another waits queues behind it, so no kind starves.
 */
function createKindLock<Kind extends string>() {
  let kind: Kind | null = null
  let active = 0
  const queue: Array<{ kind: Kind; start: () => void }> = []
  const release = () => {
    active -= 1
    if (active > 0) return
    kind = null
    const head = queue[0]
    if (!head) return
    kind = head.kind
    while (queue[0]?.kind === head.kind) {
      active += 1
      queue.shift()?.start()
    }
  }
  return {
    async run<T>(holder: Kind, fn: () => Promise<T>): Promise<T> {
      if (active === 0 || (kind === holder && queue.length === 0)) {
        kind = holder
        active += 1
      } else {
        // The release counts this holder before it starts it.
        await new Promise<void>((start) => queue.push({ kind: holder, start }))
      }
      try {
        return await fn()
      } finally {
        release()
      }
    },
    reset(): void {
      kind = null
      active = 0
      queue.length = 0
    },
  }
}

// ADR-079, decision 7: git gives the remote URL to its HTTPS helper in argv,
// and each process can read the argv of each other process. So a git network
// command and a job (a SCIP indexer, `zoekt-index` or ast-grep: each reads
// repository files and runs in the sandbox) never run at the same time in
// this container.
const networkOrJob = createKindLock<"network" | "job">()

/**
 * One SCIP indexer process at a time, inside a process slot. It waits until
 * no git network command runs ({@link withGitNetworkCommand}) before it takes
 * a process slot, so a waiting SCIP indexer holds no process slot and
 * `zoekt-index` does not wait behind it.
 */
export function withScipIndexerSlot<T>(fn: () => Promise<T>): Promise<T> {
  return scipIndexerSlots.run(() => withSandboxJob(() => processSlots.run(fn)))
}

/**
 * A git command with the remote URL in its argv (`clone`, `fetch`,
 * `ls-remote`, `remote set-url`): it runs beside
 * other network commands, but never while a job runs ({@link withSandboxJob}).
 */
export function withGitNetworkCommand<T>(fn: () => Promise<T>): Promise<T> {
  return networkOrJob.run("network", fn)
}

/**
 * A job: a SCIP indexer, `zoekt-index` or ast-grep. It runs beside other
 * jobs, but never while a git network command runs
 * ({@link withGitNetworkCommand}). Take it before a process slot, so that a
 * waiting job holds no slot.
 */
export function withSandboxJob<T>(fn: () => Promise<T>): Promise<T> {
  return networkOrJob.run("job", fn)
}

export function resetIndexerProcessSemaphoreForTests(): void {
  processSlots.reset()
  scipIndexerSlots.reset()
  networkOrJob.reset()
}
