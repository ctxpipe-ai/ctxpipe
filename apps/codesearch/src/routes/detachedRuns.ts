/**
 * The runs of the routes that continue after their POST answers 202, and
 * that the caller reads back (RFC 7240 `Prefer: respond-async`): each SCIP
 * language, Zoekt (ADR-081), the clone (CTX-1985), the merge and the ref read
 * (CTX-2068). Bun closes a request that gets no answer in 10 s, so a call
 * that can take longer answers 202, and the caller reads the run back.
 */

type DetachedRun<Result extends object> =
  /** `readAt`: the last POST or read of the run (Date.now()). */
  | { status: "running"; readAt: number }
  | ({ status: "succeeded" } & Result)
  | { status: "failed"; error: string }

const runs = new Map<string, DetachedRun<object>>()

/**
 * The time in which a caller reads a run. A run with `stopWhenUnread` that
 * no caller read for this time has no caller: it stops. Its settled run stays
 * readable for this time. The backend reads a run each second.
 */
const RUN_READ_WINDOW_MS = 60_000

export function resetDetachedRunsForTests(): void {
  runs.clear()
}

/** True when the request asks for 202 (RFC 7240). */
export function prefersAsync(prefer: string | undefined): boolean {
  return /\brespond-async\b/i.test(prefer ?? "")
}

/**
 * True when the run of `key` runs. The POST of a run that runs joins it: it
 * counts as a read.
 */
export function joinRun(key: string): boolean {
  const run = runs.get(key)
  if (run?.status !== "running") return false
  run.readAt = Date.now()
  return true
}

/** Marks the run of `key` as started, before the caller gets 202. */
export function markRunStarted(key: string): void {
  runs.set(key, { status: "running", readAt: Date.now() })
}

/** Forgets a run that did not start (its context read failed). */
export function forgetRun(key: string): void {
  runs.delete(key)
}

/** The answer to a read of a run: 404 when it is not known. */
export function readRun(
  c: { json: (body: unknown, status: 200 | 404) => Response },
  key: string,
  label: string,
): Response {
  const run = runs.get(key)
  if (!run) return c.json({ error: `${label} has not been started` }, 404)
  if (run.status === "running") run.readAt = Date.now()
  return c.json(run.status === "running" ? { status: run.status } : run, 200)
}

/**
 * Runs `run` for the run of `key` (call {@link markRunStarted} first), and
 * stores its result (the fields of the read) or its error. With
 * `stopUnreadAs` (what the error names: "the clone"), the signal of `run`
 * aborts when no caller read the run for {@link RUN_READ_WINDOW_MS}. The
 * stopped run then leaves its key, so that the next POST starts a new run
 * and no new caller gets the stop. Its key is per request, so the settled
 * run goes after that time too. `onEnd` runs last.
 */
export async function runDetached<Result extends object>(input: {
  key: string
  stopUnreadAs?: string
  run: (signal: AbortSignal) => Promise<Result>
  error: (error: unknown) => string
  onEnd?: (failed: boolean) => void
}): Promise<void> {
  const own = runs.get(input.key)
  const stop = new AbortController()
  const what = input.stopUnreadAs
  const unread = what
    ? setInterval(() => {
        const run = runs.get(input.key)
        if (
          run === own &&
          run?.status === "running" &&
          Date.now() - run.readAt >= RUN_READ_WINDOW_MS
        ) {
          runs.delete(input.key)
          stop.abort(
            new Error(
              `No caller read ${what} for ${RUN_READ_WINDOW_MS / 1000} s, so codesearch stopped it`,
            ),
          )
        }
      }, 5_000)
    : undefined
  let failed = false
  let settled: DetachedRun<object> | undefined
  try {
    settled = { status: "succeeded", ...(await input.run(stop.signal)) }
  } catch (error) {
    failed = true
    settled = { status: "failed", error: input.error(error) }
  } finally {
    clearInterval(unread)
    // A newer run owns a key that this run left.
    if (settled && runs.get(input.key) === own) {
      runs.set(input.key, settled)
      if (what)
        setTimeout(() => {
          if (runs.get(input.key) === settled) runs.delete(input.key)
        }, RUN_READ_WINDOW_MS).unref()
    }
    input.onEnd?.(failed)
  }
}
