/**
 * The start path of the checkout sandbox (ADR-079, decisions 2 to 4). Each
 * SCIP indexer, each `zoekt-index` run and each `ast-grep` request starts
 * here, as a job of the `checkout-sandbox` wrapper:
 *
 * 1. A job uid from the pool (the pool holds the volume lock while a uid is
 *    in use).
 * 2. The ownership walk: the paths that the job writes go to the job uid.
 * 3. `checkout-sandbox run -- <argv>`, with the grants on fd 3 and the status
 *    pipe on fd 4. At the time limit or above the memory limit, the broker
 *    sends SIGTERM to the wrapper, and the wrapper runs its reaper.
 * 4. The result is the status line of the wrapper. No line means that the
 *    wrapper is gone: the broker runs `checkout-sandbox reap <uid>`.
 * 5. The walk back: the written paths go back to root. Only then does the
 *    uid go back to the pool.
 *
 * When processes of a job uid can be left, or a walk back fails, the uid
 * stays out of the pool (so the volume lock stays held), and the run throws
 * `SandboxFatalError`: the caller fails the phase, and codesearch exits. The
 * restart ends each process of the container, and the recovery at the next
 * lock gives each file of a job uid back to root.
 */
import { spawn } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { REPO_CACHE_DIR } from "../../config/paths.js"
import { flushEvlog, log } from "../../observability/logger.js"
import { assertBrokerArgv } from "../../utils/brokerSpawn.js"
import {
  createJobUidPool,
  type JobUidPool,
  type SandboxJobKind,
} from "./jobUidPool.js"
import { giveBackToRoot, giveToJob, recoverJobFiles } from "./ownership.js"
import { createVolumeLock } from "./volumeLock.js"

export const CHECKOUT_SANDBOX_BINARY = "/usr/local/bin/checkout-sandbox"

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
export class SandboxFatalError extends Error {}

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
  /** A folder inside a write path where the job may make UNIX sockets. */
  sockets?: string
  argv: string[]
  /** The cwd of the job: tenant paths go here, not into argv (decision 7). */
  cwd: string
  /** The only env of the job. */
  env: Record<string, string | undefined>
  timeoutMs?: number
  /** Stop the job above this RSS, summed over the processes of its uid. */
  rssLimitMb?: number
  /** Keep at most this many bytes of the end of stdout and of stderr. */
  outputTailBytes?: number
}

export type SandboxResult = {
  /** The exit code of the job, or 128 + the signal that ended it. */
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
  overMemoryLimit: boolean
  /** The highest summed RSS of the job that the watch saw. */
  peakRssMb: number
}

type Dependencies = { pool: JobUidPool; binary: string }

export function createCheckoutSandbox({ pool, binary }: Dependencies) {
  return async function run(job: SandboxJob): Promise<SandboxResult> {
    if (job.scopeGid === undefined)
      throw new SandboxUnavailableError(
        "the repository has no scope gid: codesearch must run as root",
      )
    refuseControlCharacters(job)
    assertBrokerArgv(job.argv)
    const uid = await pool.take(job.kind, job.orgId)
    const result = await runJob(binary, job, uid).catch(
      (error: unknown) => error as Error,
    )
    // The uid stays out of the pool: processes of it can be left.
    if (result instanceof SandboxFatalError) throw result
    try {
      await giveBackToRoot(job.write)
    } catch (error) {
      throw new SandboxFatalError(
        `the walk back to root failed for job uid ${uid}: ${errorText(error)}`,
      )
    }
    await pool.give(uid)
    if (result instanceof Error) throw result
    return result
  }
}

async function runJob(
  binary: string,
  job: SandboxJob,
  uid: number,
): Promise<SandboxResult> {
  await giveToJob(job.write, uid)
  const outcome = await startWrapper(binary, job, uid)
  if (outcome.status === undefined) {
    // The wrapper is gone: its reaper may not have run.
    const reaped = await runCommand(binary, ["reap", String(uid)])
    if (reaped.code !== 0)
      throw new SandboxFatalError(
        `the sandbox wrapper ended with no result, and the reaper of job uid ${uid} failed (exit ${reaped.code}): ${reaped.stderr.trim()}`,
      )
    throw new Error(`the sandbox wrapper ended with no result (job uid ${uid})`)
  }
  const line = outcome.status.trim()
  if (line.startsWith("reaper:"))
    throw new SandboxFatalError(
      `processes of job uid ${uid} can be left: ${line}`,
    )
  if (line.startsWith("unavailable:"))
    throw new SandboxUnavailableError(line.slice("unavailable:".length).trim())
  const code = /^exit (\d+)$/.exec(line)?.[1]
  if (code === undefined)
    throw new Error(`the sandbox wrapper wrote an unknown result: ${line}`)
  const { status: _, ...rest } = outcome
  return { ...rest, exitCode: Number(code) }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
    job.sockets ?? "",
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
  if (job.sockets) lines.push(`sockets ${job.sockets}`)
  for (const [name, value] of Object.entries(job.env))
    if (value !== undefined) lines.push(`env ${name}=${value}`)
  return `${lines.join("\n")}\n`
}

type WrapperOutcome = Omit<SandboxResult, "exitCode"> & {
  /** The status line, or undefined when the wrapper wrote none. */
  status: string | undefined
}

function startWrapper(
  binary: string,
  job: SandboxJob,
  uid: number,
): Promise<WrapperOutcome> {
  const tailBytes = job.outputTailBytes ?? 64 * 1024
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["run", "--", ...job.argv], {
      cwd: job.cwd,
      // The wrapper needs no env, and it clears it for the job.
      env: {},
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    })
    const tail = (stream: NodeJS.ReadableStream | null | undefined) => {
      let text = ""
      stream?.setEncoding("utf8")
      stream?.on("data", (data: string) => {
        text = (text + data).slice(-tailBytes)
      })
      return () => text
    }
    const stdout = tail(child.stdout)
    const stderr = tail(child.stderr)
    let status = ""
    const statusPipe = child.stdio[4] as NodeJS.ReadableStream
    statusPipe.setEncoding("utf8")
    statusPipe.on("data", (data: string) => (status += data))
    const grantPipe = child.stdio[3] as NodeJS.WritableStream
    // A wrapper that ends before it reads the grants closes the pipe; its
    // missing status line then gives the result.
    grantPipe.on("error", () => {})
    grantPipe.end(grantsText(job, uid))

    let timedOut = false
    let overMemoryLimit = false
    let peakRssMb = 0
    const stop = () => child.kill("SIGTERM")
    const timer =
      job.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            stop()
          }, job.timeoutMs)
    const watch = setInterval(() => {
      void rssOfUid(uid).then((mb) => {
        peakRssMb = Math.max(peakRssMb, mb)
        if (
          job.rssLimitMb !== undefined &&
          mb > job.rssLimitMb &&
          !overMemoryLimit
        ) {
          overMemoryLimit = true
          stop()
        }
      })
    }, 200)

    child.on("error", (error) => {
      clearTimeout(timer)
      clearInterval(watch)
      reject(error)
    })
    child.on("close", () => {
      clearTimeout(timer)
      clearInterval(watch)
      resolve({
        status: status === "" ? undefined : status,
        stdout: stdout(),
        stderr: stderr(),
        timedOut,
        overMemoryLimit,
        peakRssMb,
      })
    })
  })
}

/** The summed RSS in MB of the processes whose real uid is `uid`. */
async function rssOfUid(uid: number): Promise<number> {
  let kb = 0
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const status = await readFile(`/proc/${entry}/status`, "utf8").catch(
      () => "",
    )
    if (/^Uid:\s+(\d+)/m.exec(status)?.[1] !== String(uid)) continue
    kb += Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1] ?? 0)
  }
  return kb / 1024
}

/** Runs a command to its end, with no env, and returns its output. */
export function runCommand(
  binary: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: {},
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data) => (stdout += data))
    child.stderr.on("data", (data) => (stderr += data))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

/** The data volume: the parent of the repository cache. */
const DATA_DIR = dirname(REPO_CACHE_DIR)

let defaultSandbox: ReturnType<typeof createCheckoutSandbox> | undefined

/**
 * The one start path of each indexer, `zoekt-index` and `ast-grep`. When
 * processes or files of a job uid can be left, codesearch exits.
 */
export function runInCheckoutSandbox(job: SandboxJob): Promise<SandboxResult> {
  defaultSandbox ??= createCheckoutSandbox({
    binary: CHECKOUT_SANDBOX_BINARY,
    pool: createJobUidPool(
      createVolumeLock(
        join(DATA_DIR, ".codesearch-lock"),
        async () => {
          await recoverJobFiles(DATA_DIR)
        },
        (reason) => exitOnSandboxFatal(new SandboxFatalError(reason)),
      ),
    ),
  })
  return defaultSandbox(job).catch((error: unknown) => {
    if (error instanceof SandboxFatalError) void exitOnSandboxFatal(error)
    throw error
  })
}

/**
 * Processes or files of a job uid can be left (ADR-079, decision 2): log the
 * reason and exit. The runtime restarts the container, which ends each
 * process in it, and the recovery at the next lock gives each file of a job
 * uid back to root.
 */
export async function exitOnSandboxFatal(
  error: SandboxFatalError,
): Promise<never> {
  log.error({
    message: "checkout sandbox: codesearch exits",
    error: error.message,
  })
  await flushEvlog().catch(() => {})
  process.exit(1)
}
