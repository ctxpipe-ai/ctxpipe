/**
 * The start path of each job of an index run in its isolated sandbox
 * (ADR-081, decision 2): each SCIP indexer and `zoekt-index`. The VM of the
 * task is the boundary, and the runner is a non-root user with no
 * capability, so a job is a plain child of the runner, with the limits of
 * today's path:
 *
 * - The job is the leader of a process group of its own. At its wall-clock
 *   limit or above its memory limit, the runner ends each process of the
 *   group. When the leader exits, the runner ends each process of the group
 *   that is left.
 * - The wall-clock limit is the limit of the job, and at most the time to
 *   the end of the jobs of the run.
 * - The memory of a SCIP job is the summed RSS of the processes of its group.
 *
 * It refuses root: the query server runs as root, and there each job starts
 * in the checkout sandbox. Only the runner calls it (`brokerSpawn.test.ts`).
 */
import { readdir, readFile } from "node:fs/promises"
import { constants } from "node:os"

import { spawnIsolatedTaskJob } from "../../utils/brokerSpawn.js"
import type { SandboxJob, SandboxResult } from "../sandbox/checkoutSandbox.js"

export async function runTaskJob(
  job: SandboxJob,
  jobsEndMs: number,
): Promise<SandboxResult> {
  if (process.getuid?.() === 0)
    throw new Error(
      "A job starts with no wrapper only in the isolated sandbox, which runs no process as root",
    )
  const timeoutMs = Math.min(job.timeoutMs ?? Infinity, jobsEndMs - Date.now())
  // The end of the jobs of the run is past: the job does not start.
  if (timeoutMs <= 0)
    return {
      exitCode: 128 + constants.signals.SIGKILL,
      stdout: "",
      stderr: "",
      overMemoryLimit: false,
      timedOut: true,
      peakRssMb: 0,
    }

  const env = Object.fromEntries(
    Object.entries(job.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
  const child = spawnIsolatedTaskJob(job.argv as [string, ...string[]], {
    cwd: job.cwd,
    env,
    // A new session and process group, with the job as its leader.
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const group = child.pid
  const endGroup = () => {
    if (group === undefined) return
    try {
      process.kill(-group, "SIGKILL")
    } catch {
      // No process of the group is left.
    }
  }

  // Keep only the end of stdout and of stderr.
  const tailBytes = 128 * 1024
  const tail = (stream: NodeJS.ReadableStream | null) => {
    let text = ""
    stream?.setEncoding("utf8")
    stream?.on("data", (data: string) => {
      text = (text + data).slice(-tailBytes)
    })
    return {
      text: () => text,
      closed: new Promise<void>((resolve) => {
        if (!stream) resolve()
        stream?.on("close", resolve)
      }),
    }
  }
  const stdout = tail(child.stdout)
  const stderr = tail(child.stderr)

  let timedOut = false
  let overMemoryLimit = false
  let peakRssMb = 0
  const deadline = setTimeout(() => {
    timedOut = true
    endGroup()
  }, timeoutMs)
  // Only a SCIP job has a memory limit and reports its peak memory, as on
  // today's path. A poll starts only when the last one has ended.
  let polling = false
  const watch =
    job.kind !== "scip" || group === undefined
      ? undefined
      : setInterval(() => {
          if (polling) return
          polling = true
          void rssOfGroup(group)
            .then((mb) => {
              peakRssMb = Math.max(peakRssMb, mb)
              if (job.rssLimitMb !== undefined && mb > job.rssLimitMb) {
                overMemoryLimit = true
                endGroup()
              }
            })
            .catch(() => {
              // A poll that fails cannot see the memory of the job, so the
              // job ends.
              overMemoryLimit = true
              endGroup()
            })
            .finally(() => {
              polling = false
            })
        }, 200)

  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", (code, signal) => {
        // A job that ended in time is never a timeout.
        clearTimeout(deadline)
        resolve(code ?? 128 + (signal ? constants.signals[signal] : 0))
      })
    })
    // A process that left the group can still hold the pipes open: wait for
    // them a short time only.
    endGroup()
    await Promise.race([
      Promise.all([stdout.closed, stderr.closed]),
      new Promise((done) => setTimeout(done, 5_000)),
    ])
    child.stdout?.destroy()
    child.stderr?.destroy()
    return {
      exitCode,
      stdout: stdout.text(),
      stderr: stderr.text(),
      overMemoryLimit,
      timedOut,
      peakRssMb,
    }
  } finally {
    clearTimeout(deadline)
    clearInterval(watch)
    endGroup()
  }
}

/**
 * The summed RSS in MB of the processes of the process group `group`. A
 * process that ends between the listing and the reads is skipped; each other
 * failed read fails the poll.
 */
async function rssOfGroup(group: number): Promise<number> {
  let kb = 0
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const gone = (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ESRCH") return ""
      throw error
    }
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(gone)
    // The fields after the command name: state, ppid, pgrp, …
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (fields[2] !== String(group)) continue
    const status = await readFile(`/proc/${entry}/status`, "utf8").catch(gone)
    kb += Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1] ?? 0)
  }
  return kb / 1024
}
