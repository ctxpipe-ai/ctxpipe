/**
 * The start path of the checkout sandbox (ADR-079, decisions 2 to 4). Each
 * SCIP indexer, each `zoekt-index` run and each `ast-grep` request starts
 * here, as a job of the `checkout-sandbox` wrapper:
 *
 * 1. A job uid from the pool. codesearch holds the volume lock from its
 *    start until it exits.
 * 2. The ownership walk: the paths that the job writes go to the job uid.
 * 3. `checkout-sandbox run -- <argv>`, with the grants on fd 3 and the status
 *    pipe on fd 4. Above the memory limit or after the wall-clock limit, the
 *    broker sends SIGTERM to the wrapper, and the wrapper runs its reaper.
 * 4. The result is the status line of the wrapper. No line means that the
 *    wrapper is gone: the broker runs `checkout-sandbox reap <uid>`.
 * 5. The walk back: the written paths go back to root. Only then does the
 *    uid go back to the pool.
 *
 * When processes of a job uid can be left, or a walk back fails, the uid
 * stays out of the pool, and the run calls `onFatal`: in production,
 * codesearch stops its jobs (`stopSandbox`) and exits, and the run never
 * settles. No new job starts. The recovery at the start of the next task
 * gives each file of a job uid back to root.
 */
import type { ChildProcess } from "node:child_process"
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  statfs,
} from "node:fs/promises"

import { DATA_VOLUME_DIR, VOLUME_LOCK_PATH } from "../../config/paths.js"
import { flushEvlog, log } from "../../observability/logger.js"
import { spawnBrokerChild } from "../../utils/brokerSpawn.js"
import { runTaskJob } from "../indexSandbox/taskJobs.js"
import {
  createJobUidPool,
  type JobUidPool,
  type SandboxJobKind,
} from "./jobUidPool.js"
import {
  CHECKOUT_SANDBOX_BINARY,
  closeRootHelpers,
  giveBackToRoot,
  giveToJob,
  recoverJobFiles,
  rootHelpersEnded,
  runToEnd,
  SandboxStoppingError,
} from "./ownership.js"

export { SandboxStoppingError } from "./ownership.js"
import { createVolumeLock } from "./volumeLock.js"

/** The job did not run: a step of the wrapper before the exec failed. */
export class SandboxUnavailableError extends Error {
  constructor(reason: string) {
    super(`sandbox unavailable: ${reason}`)
  }
}

/**
 * Processes or files of a job uid can be left. The uid stays out of the
 * pool. The caller fails the phase, and codesearch must exit.
 */
class SandboxFatalError extends Error {}

/** codesearch stops (`stopSandbox`): no new job starts. */
export type SandboxJob = {
  kind: SandboxJobKind
  /** The organization of the job: the pool limits structural searches. */
  orgId: string
  /**
   * The scope gid of the repository: the one supplementary group of the job.
   * A broker that does not run as root has none, and it cannot start a job.
   */
  scopeGid: number | undefined
  /** Paths that the job reads (the checkout of a reader). */
  read: string[]
  /** Paths that the job writes. They belong to the job uid while it runs. */
  write: string[]
  /**
   * The job may use `/dev/shm`, which all jobs of the container share
   * (ADR-079, decision 6). Only a SCIP job of scip-clang sets it, because
   * scip-clang makes its worker queues there. A reader never gets it.
   */
  scratch?: boolean
  argv: string[]
  /** The cwd of the job: tenant paths go here, not into argv (decision 7). */
  cwd: string
  /** The only env of the job. */
  env: Record<string, string | undefined>
  /**
   * Stop the job above this memory: the RSS summed over the processes of its
   * uid, plus its files in /dev/shm when it has the scratch grant.
   */
  rssLimitMb?: number
  /** Stop the job after this wall-clock time. */
  timeoutMs?: number
}

export type SandboxResult = {
  /** The exit code of the job, or 128 + the signal that ended it. */
  exitCode: number
  stdout: string
  stderr: string
  overMemoryLimit: boolean
  /** The job ran past its `timeoutMs`, and the broker stopped it. */
  timedOut: boolean
  /** The highest summed RSS of the job that the watch saw. */
  peakRssMb: number
}

type Dependencies = {
  pool: JobUidPool
  binary: string
  /**
   * Processes or files of a job uid can be left: codesearch must exit. The
   * returned promise does not settle in production, so the caller keeps its
   * locks and its job folder until the exit.
   */
  onFatal: (error: SandboxFatalError) => Promise<never>
}

export function createCheckoutSandbox({ pool, binary, onFatal }: Dependencies) {
  // A fatal error of this sandbox. In production, `onFatal` also sets
  // `processFatal`. A test gives its own `onFatal`, and this value then stops
  // only the sandbox of that test.
  let fatal: SandboxFatalError | undefined
  const stopped = () => fatal ?? processFatal
  return async function run(job: SandboxJob): Promise<SandboxResult> {
    // After a fatal error or the stop, no new job starts.
    const before = stopped()
    if (before) return onFatal(before)
    if (stopRequested) throw new SandboxStoppingError()
    if (job.scopeGid === undefined)
      throw new SandboxUnavailableError(
        "the repository has no scope gid: codesearch must run as root",
      )
    refuseControlCharacters(job)
    // Only a SCIP job runs one at a time (the SCIP slot), so a reader never
    // gets the shared folder: a reader that asks for it is a fault.
    if (job.scratch && job.kind !== "scip")
      throw new Error(
        `only a SCIP job gets the scratch grant, not a ${job.kind} job`,
      )
    const uid = await pool.take(job.kind, job.orgId)
    // The stop waits for each job from here: its walks and its wrapper. No
    // await comes between this check and the entry in `rootWork`.
    if (stopRequested) {
      pool.give(uid)
      throw new SandboxStoppingError()
    }
    const work = (async () => {
      let result = await runJob(binary, job, uid, stopped).catch(
        (error: unknown) =>
          error instanceof Error ? error : new Error(String(error)),
      )
      // The uid stays out of the pool: processes of it can be left.
      if (!(result instanceof SandboxFatalError))
        await giveBackToRoot(job.write).catch((error: unknown) => {
          result = new SandboxFatalError(
            `the walk back to root failed for job uid ${uid}: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
      return result
    })()
    const result = await track(work)
    if (result instanceof SandboxFatalError) {
      fatal = result
      return onFatal(result)
    }
    pool.give(uid)
    if (result instanceof Error) throw result
    return result
  }
}

async function runJob(
  binary: string,
  job: SandboxJob,
  uid: number,
  stopped: () => SandboxFatalError | undefined,
): Promise<SandboxResult> {
  // A start of another task on the volume can remove a job folder before
  // the job got its uid: fail the job, never run it without its folder.
  for (const path of job.write) await lstat(path)
  await giveToJob(job.write, uid)
  // The broker starts the wrapper as root in the cwd of the job. An earlier
  // job can have put a symlink at that path: the cwd must be its own real
  // path, in a grant of the job.
  const cwd = await realpath(job.cwd).catch(() => undefined)
  if (
    cwd !== job.cwd ||
    ![...job.read, ...job.write].some(
      (grant) => cwd === grant || cwd.startsWith(`${grant}/`),
    )
  )
    throw new SandboxUnavailableError(
      "the cwd of the job is not a real folder in its grants",
    )
  // A fatal error can come while the job waits for its uid, its walk or its
  // cwd check: then the wrapper does not start. No await comes between this
  // check and the start.
  const fatal = stopped()
  if (fatal) throw fatal
  if (stopRequested) throw new SandboxStoppingError()
  const wrapper = startWrapper(binary, job, uid)
  const status = await wrapper.exited
  if (status === undefined) {
    // The wrapper is gone: its reaper may not have run, and a process of the
    // job can hold the output pipes. Reap before the pipes are drained.
    const reaped = await runToEnd(binary, ["reap", String(uid)], "", {
      duringStop: true,
    }).catch((error: unknown) => ({
      code: null,
      stderr: error instanceof Error ? error.message : String(error),
    }))
    if (reaped.code !== 0)
      throw new SandboxFatalError(
        `the sandbox wrapper ended with no result, and the reaper of job uid ${uid} failed (exit ${reaped.code}): ${reaped.stderr.trim()}`,
      )
    await wrapper.drained
    throw new Error(`the sandbox wrapper ended with no result (job uid ${uid})`)
  }
  const line = status.trim()
  if (line.startsWith("reaper:"))
    throw new SandboxFatalError(
      `processes of job uid ${uid} can be left: ${line}`,
    )
  // The reaper of the wrapper ended each process of the job: the pipes close.
  const output = await wrapper.drained
  if (line.startsWith("unavailable:"))
    throw new SandboxUnavailableError(line.slice("unavailable:".length).trim())
  const code = /^exit (\d+)$/.exec(line)?.[1]
  if (code === undefined)
    throw new Error(`the sandbox wrapper wrote an unknown result: ${line}`)
  return { ...output, exitCode: Number(code) }
}

/**
 * The wrapper reads one grant on each line. A path or an env value can come
 * from repository content (a folder name), so a newline, a carriage return
 * or a NUL byte in one could add a grant. Refuse the job.
 */
function refuseControlCharacters(job: SandboxJob): void {
  const values = [
    ...job.read,
    ...job.write,
    job.cwd,
    ...Object.entries(job.env).flatMap(([name, value]) => [name, value ?? ""]),
  ]
  const bad = values.find((value) => /[\n\r\0]/.test(value))
  if (bad !== undefined)
    throw new Error(
      `the sandbox job has a control character in a path or an env value: ${JSON.stringify(bad)}`,
    )
}

function grantsText(job: SandboxJob, uid: number): string {
  const lines = [`uid ${uid}`, `group ${job.scopeGid}`]
  for (const path of job.read) lines.push(`read ${path}`)
  for (const path of job.write) lines.push(`write ${path}`)
  if (job.scratch) lines.push("scratch /dev/shm")
  for (const [name, value] of Object.entries(job.env))
    if (value !== undefined) lines.push(`env ${name}=${value}`)
  return `${lines.join("\n")}\n`
}

type Wrapper = {
  /**
   * The status line, when the wrapper has exited and its status pipe has
   * closed; undefined when it wrote none. A process of the job can hold the
   * output pipes after the wrapper is gone, so this does not wait for them.
   */
  exited: Promise<string | undefined>
  /** The output of the job, when its pipes have closed. */
  drained: Promise<Omit<SandboxResult, "exitCode">>
}

function startWrapper(binary: string, job: SandboxJob, uid: number): Wrapper {
  // Keep only the end of stdout and of stderr.
  const tailBytes = 128 * 1024
  const child = spawnBrokerChild([binary, "run", "--", ...job.argv], {
    cwd: job.cwd,
    // The wrapper needs no env, and it clears it for the job.
    env: {},
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
  })
  // `stopSandbox` stops each running wrapper. No await comes between the
  // stop check of `runJob` and this line.
  wrappers.add(child)
  child.once("exit", () => wrappers.delete(child))
  const tail = (stream: NodeJS.ReadableStream | null | undefined) => {
    let text = ""
    stream?.setEncoding("utf8")
    stream?.on("data", (data: string) => {
      text = (text + data).slice(-tailBytes)
    })
    return new Promise<string>((resolve) => {
      if (!stream) resolve("")
      stream?.on("close", () => resolve(text))
    })
  }
  const stdout = tail(child.stdout)
  const stderr = tail(child.stderr)
  const statusPipe = child.stdio[4] as NodeJS.ReadableStream
  const status = tail(statusPipe)
  const grantPipe = child.stdio[3] as NodeJS.WritableStream
  // A wrapper that ends before it reads the grants closes the pipe; its
  // missing status line then gives the result.
  grantPipe.on("error", () => {})
  grantPipe.end(grantsText(job, uid))

  let overMemoryLimit = false
  let peakRssMb = 0
  // Only a SCIP job has a memory limit and reports its peak memory: the
  // other jobs do not scan /proc. A poll starts only when the last one has
  // ended, so slow listings do not stack up.
  let polling = false
  let pollFailed = false
  const watch =
    job.kind !== "scip"
      ? undefined
      : setInterval(() => {
          if (polling) return
          polling = true
          void memoryOfUid(uid, job.scratch === true)
            .then(({ mb, tooManyShmInodes }) => {
              peakRssMb = Math.max(peakRssMb, mb)
              if (
                ((job.rssLimitMb !== undefined && mb > job.rssLimitMb) ||
                  tooManyShmInodes) &&
                !overMemoryLimit
              ) {
                overMemoryLimit = true
                // The wrapper ends the job and runs its reaper.
                child.kill("SIGTERM")
              }
            })
            .catch((error: unknown) => {
              // A poll that fails cannot see the memory of the job, so the
              // job ends.
              if (pollFailed) return
              pollFailed = true
              log.warn({
                step: "codesearch.sandbox.memory_poll_failed",
                message: `checkout sandbox: the memory poll of uid ${uid} failed, so its job ends: ${String(error)}`,
              })
              child.kill("SIGTERM")
            })
            .finally(() => {
              polling = false
            })
        }, 200)

  // Past its wall-clock limit, the wrapper ends the job and runs its reaper,
  // as above the memory limit.
  let timedOut = false
  const deadline =
    job.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true
          child.kill("SIGTERM")
        }, job.timeoutMs)
  const stopWatching = () => {
    clearInterval(watch)
    clearTimeout(deadline)
  }

  const exit = new Promise<void>((resolve, reject) => {
    child.on("error", reject)
    child.on("exit", () => {
      // A job that ended in time is never a timeout, also when its pipes
      // close later.
      clearTimeout(deadline)
      resolve()
    })
  })
  const exited = Promise.all([exit, status]).then(([, line]) => {
    stopWatching()
    return line === "" ? undefined : line
  })
  exited.catch(stopWatching)
  const drained = Promise.all([stdout, stderr]).then(([out, err]) => ({
    stdout: out,
    stderr: err,
    overMemoryLimit,
    timedOut,
    peakRssMb,
  }))
  return { exited, drained }
}

/**
 * The memory in MB of a job uid: the summed RSS of its processes, and with
 * the scratch grant the pages in use in /dev/shm. /dev/shm is memory that
 * all jobs of the container share, and RSS does not count a file there. A
 * file that a process maps counts twice, so the limit is only stricter.
 *
 * The wrapper starts a scratch job only when /dev/shm is empty, and only
 * one SCIP job runs at a time, so each page and inode in use there is of
 * this job. The counts of the file system also
 * hold a file that is removed but still open, and a file with no name, which
 * no listing shows. An empty file has no pages, but its inode is memory of
 * the container too, so more than 4096 inodes end the job as its memory
 * does. A /dev/shm with no size or inode limit gives no counts, so the poll
 * fails and the job ends.
 */
async function memoryOfUid(
  uid: number,
  scratch: boolean,
): Promise<{ mb: number; tooManyShmInodes: boolean }> {
  const rss = await rssOfUid(uid)
  if (!scratch) return { mb: rss, tooManyShmInodes: false }
  // The count holds only while /dev/shm is the sticky folder of root that
  // the wrapper checked at the start. A runtime that changes it fails the
  // poll, so the job ends.
  const folder = await lstat("/dev/shm")
  if (
    !folder.isDirectory() ||
    folder.uid !== 0 ||
    (folder.mode & 0o7777) !== 0o1777
  )
    throw new Error("/dev/shm is no longer a folder of root with mode 1777")
  const shm = await statfs("/dev/shm")
  if (shm.blocks === 0 || shm.files === 0)
    throw new Error("/dev/shm has no size or inode limit to count")
  const bytes = (shm.blocks - shm.bfree) * shm.bsize
  // The folder itself is one inode.
  const inodes = shm.files - shm.ffree - 1
  return {
    mb: rss + bytes / 1024 / 1024,
    tooManyShmInodes: inodes > 4096,
  }
}

/**
 * The summed RSS in MB of the processes whose real uid is `uid`. A process
 * that ends between the listing and the read of its status is skipped; each
 * other failed read fails the poll, so the job ends.
 */
async function rssOfUid(uid: number): Promise<number> {
  let kb = 0
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const status = await readFile(`/proc/${entry}/status`, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ESRCH") return ""
        throw error
      },
    )
    if (/^Uid:\s+(\d+)/m.exec(status)?.[1] !== String(uid)) continue
    kb += Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1] ?? 0)
  }
  return kb / 1024
}

let defaultSandbox: ReturnType<typeof createCheckoutSandbox> | undefined
/** Set at the first lock: the process holds the lock until it exits. */
let volumeHeld: Promise<void> | undefined
/** The wrappers that run now. */
const wrappers = new Set<ChildProcess>()
/**
 * The work that runs root helpers on the volume (walks, removals, reaps):
 * the recovery, the start steps, and each job from the take of its uid to
 * its walk back to root. The stop waits for it.
 */
const rootWork = new Set<Promise<unknown>>()

function track<T>(work: Promise<T>): Promise<T> {
  rootWork.add(work)
  return work.finally(() => rootWork.delete(work))
}
/**
 * Set when this process holds the volume lock: root helpers can run. The
 * lock is held until the exit, which frees it.
 */
let volumeLocked = false
/** Set by `stopSandbox`: no new job starts. */
let stopRequested = false
let stopping: Promise<void> | undefined
/** Set at the first fatal error: codesearch exits. */
let exiting: Promise<never> | undefined
/** The first fatal error of the process: no new job starts after it. */
let processFatal: SandboxFatalError | undefined

/**
 * Takes the volume lock, once: codesearch holds it until it exits. So a new
 * task on the volume waits at its start until the old codesearch has ended
 * its jobs and exited (`stopSandbox`).
 */
function holdVolume(): Promise<void> {
  volumeHeld ??= takeVolume().catch((error: unknown) => {
    volumeHeld = undefined
    throw error
  })
  return volumeHeld
}

/**
 * Takes the volume lock, then runs the recovery. A crash of codesearch frees
 * the lock, but a process of a job uid can still run. So the recovery first
 * ends each process of the job uid range, and only then gives each file of a
 * job uid back to root. When it fails, codesearch exits, and no file is
 * walked.
 */
async function takeVolume(): Promise<void> {
  await mkdir(DATA_VOLUME_DIR, { recursive: true })
  await createVolumeLock(VOLUME_LOCK_PATH).lock()
  // A stop while this process waited for the lock: no root helper starts,
  // and the exit frees the lock.
  if (stopRequested) return new Promise<never>(() => {})
  volumeLocked = true
  try {
    await track(
      (async () => {
        const reaped = await runToEnd(
          CHECKOUT_SANDBOX_BINARY,
          ["reap-all"],
          "",
          { duringStop: true },
        )
        if (reaped.code !== 0)
          throw new Error(
            `the reap of the job uids before the recovery failed (exit ${reaped.code}): ${reaped.stderr.trim()}`,
          )
        warnOfBlockedScratch(reaped.stderr)
        const recovered = await recoverJobFiles(DATA_VOLUME_DIR)
        if (recovered > 0)
          log.warn({
            step: "codesearch.sandbox.recovered",
            message: `checkout sandbox: ${recovered} files of job uids went back to root`,
          })
      })(),
    )
  } catch (error) {
    return exitOnSandboxFatal(
      new SandboxFatalError(
        error instanceof Error ? error.message : String(error),
      ),
    )
  }
}

/**
 * Runs the start steps of codesearch under the volume lock, after the
 * recovery gave each file of a job uid back to root. Root has no
 * `DAC_OVERRIDE`, so the start removals see only files of root. No job of
 * another task on the volume runs, so the start self-test can use the SCIP
 * job uid.
 */
export async function startUnderVolumeLock<T>(
  steps: () => Promise<T>,
): Promise<T> {
  // After the stop, no start step begins, and a step that the stop refused
  // ends nothing: the stop exits codesearch.
  const stopped = new Promise<never>(() => {})
  await holdVolume()
  if (stopRequested) return stopped
  try {
    const value = await track(steps())
    return stopRequested ? stopped : value
  } catch (error) {
    if (stopRequested) return stopped
    throw error
  }
}

/**
 * Stops the jobs of this process before codesearch exits: at SIGTERM, and
 * after a fatal error. A deploy can start the new task while this one
 * stops; the volume lock keeps the new task waiting until this process
 * exits. No new job, start step or root helper starts after this call (a
 * running job still walks its files back to root). It stops each running
 * wrapper, which ends its job, waits for each piece of `rootWork` and for
 * each root helper that runs, and then ends each process of the job uid
 * range that is left (`reap-all`). It returns only
 * when none is left. Else it does not return: codesearch keeps the lock until
 * the container ends.
 */
export function stopSandbox(): Promise<void> {
  stopRequested = true
  closeRootHelpers()
  stopping ??= (async () => {
    // A process that waits for the lock ran no root helper on the volume.
    if (!volumeLocked) return
    for (const child of wrappers) child.kill("SIGTERM")
    // The recovery, the start steps and each job that took its uid end first
    // (a job walks its files back to root), then each root helper that still
    // runs, such as the removal of a job folder: no walk or removal of this
    // task changes the volume after the lock goes.
    await Promise.allSettled(rootWork)
    await rootHelpersEnded()
    const reaped = await runToEnd(CHECKOUT_SANDBOX_BINARY, ["reap-all"], "", {
      duringStop: true,
    }).catch((error: Error) => ({ code: null, stderr: error.message }))
    if (reaped.code === 0) return warnOfBlockedScratch(reaped.stderr)
    log.error({
      step: "codesearch.sandbox.stop_reap_failed",
      message: `checkout sandbox: a job process is left at the stop (exit ${reaped.code}); codesearch keeps the volume lock until the container ends`,
      error: reaped.stderr.trim(),
    })
    await flushEvlog().catch(() => {})
    await new Promise<never>(() => {})
  })()
  return stopping
}

/**
 * `reap-all` keeps each entry of another owner in /dev/shm (only the entries
 * of a job uid go), and such an entry stops each scratch job: scip-clang
 * then does not run. Each `scratch blocked:` line of `reap-all` names one
 * entry, so the cause is in the logs before a job fails.
 */
function warnOfBlockedScratch(stderr: string): void {
  for (const line of stderr.split("\n")) {
    if (!line.startsWith("scratch blocked: ")) continue
    log.warn({
      step: "codesearch.sandbox.scratch_blocked",
      message: `checkout sandbox: ${line.slice("scratch blocked: ".length)}`,
    })
  }
}

/** The start path of a job: `runInCheckoutSandbox`, or a test stand-in. */
type SandboxRunner = (job: SandboxJob) => Promise<SandboxResult>

/**
 * The one start path of each indexer, `zoekt-index` and `ast-grep`. When
 * processes or files of a job uid can be left, codesearch exits.
 */
export function runInCheckoutSandbox(job: SandboxJob): Promise<SandboxResult> {
  defaultSandbox ??= createCheckoutSandbox({
    binary: CHECKOUT_SANDBOX_BINARY,
    onFatal: exitOnSandboxFatal,
    pool: createJobUidPool(holdVolume),
  })
  return defaultSandbox(job)
}

/** The start path of each job of this process: see `useSandboxRunner`. */
let startPath: SandboxRunner = runInCheckoutSandbox

/**
 * Sets the start path of each job of this process: the one test seam of the
 * sandbox. Only a test calls it, with the stand-in `runDirect` or with a
 * runner of its own. A process that does not call it starts each job with
 * `runInCheckoutSandbox`. The policy test in `brokerSpawn.test.ts` refuses a
 * call outside the tests.
 */
export function useSandboxRunner(runner: SandboxRunner): void {
  startPath = runner
}

/**
 * Sets the start path of the jobs of an index run in its isolated sandbox
 * (ADR-081, decision 2): each job starts with no wrapper (`runTaskJob`), and
 * ends at the latest at `jobsEndMs`. The VM of the task is the boundary.
 * Only the runner calls it (`brokerSpawn.test.ts`). It refuses root: the
 * query server runs as root, and there each job starts in the checkout
 * sandbox.
 */
export function useIsolatedTaskJobs(jobsEndMs: number): void {
  if (process.getuid?.() === 0)
    throw new Error(
      "The jobs of an index run start with no wrapper only in the isolated sandbox, which runs no process as root",
    )
  startPath = (job) => runTaskJob(job, jobsEndMs)
}

/** Starts a job on the start path of this process. */
export function startSandboxJob(job: SandboxJob): Promise<SandboxResult> {
  return startPath(job)
}

/**
 * Processes or files of a job uid can be left (ADR-079, decision 2): log the
 * reason, stop the jobs (`stopSandbox`) and exit. The recovery at the start
 * of the next task gives each file of a job uid back to root.
 */
function exitOnSandboxFatal(error: SandboxFatalError): Promise<never> {
  processFatal ??= error
  exiting ??= (async () => {
    log.error({
      step: "codesearch.sandbox.fatal_exit",
      message: "checkout sandbox: codesearch exits",
      error: error.message,
    })
    // The jobs end before the exit frees the volume lock.
    await stopSandbox()
    await Promise.race([
      flushEvlog().catch(() => {}),
      new Promise((done) => setTimeout(done, 2_000)),
    ])
    process.exit(1)
  })()
  return exiting
}
