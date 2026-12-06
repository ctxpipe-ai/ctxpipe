import { readFileSync } from "node:fs"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"

import type { SandboxJob } from "../sandbox/checkoutSandbox.js"
import { runTaskJob } from "./taskJobs.js"

// The start path of the jobs of an index run in its isolated sandbox
// (ADR-081): real processes, with the /proc of Linux (the Docker test image).

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "task-jobs-"))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

function job(script: string, more: Partial<SandboxJob> = {}): SandboxJob {
  return {
    kind: "scip",
    orgId: "org_task",
    scopeGid: undefined,
    read: [],
    write: [cwd],
    argv: ["sh", "-c", script],
    cwd,
    env: { PATH: process.env.PATH },
    ...more,
  }
}

const farAway = () => Date.now() + 600_000

/**
 * A process that still runs. A killed process whose parent ended stays a
 * zombie (state `Z`) until PID 1 reaps it, and a PID 1 with no init (the
 * runner of the task, a CI container) does not reap it. It runs no code, so
 * it counts as ended.
 */
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat[stat.lastIndexOf(")") + 2] !== "Z"
  } catch {
    return false
  }
}

describe("runTaskJob as root", () => {
  it("refuses to start a job, as in the query server", async () => {
    expect(process.getuid?.()).toBe(0)
    await expect(runTaskJob(job("true"), farAway())).rejects.toThrow(/root/)
  })
})

describe("runTaskJob", () => {
  // The runner is the non-root user of the image. The forks pool runs this
  // file in a worker process of its own, so the worker drops root for good.
  beforeAll(() => {
    process.setgroups?.([])
    process.setgid?.(10001)
    process.setuid?.(10001)
  })

  it("runs the argv in the cwd with only the env of the job, and gives its exit code and output", async () => {
    process.env.TASK_JOBS_SECRET = "runner-only"
    try {
      const result = await runTaskJob(
        job(
          `pwd; echo "x=$X s=$\{TASK_JOBS_SECRET:-none}"; echo err >&2; exit 7`,
          {
            env: { PATH: process.env.PATH, X: "1" },
          },
        ),
        farAway(),
      )
      expect(result).toMatchObject({
        exitCode: 7,
        stdout: `${await realpath(cwd)}\nx=1 s=none\n`,
        stderr: "err\n",
        overMemoryLimit: false,
        timedOut: false,
      })
    } finally {
      delete process.env.TASK_JOBS_SECRET
    }
  })

  it("keeps only the end of a long output", async () => {
    const result = await runTaskJob(
      job("head -c 300000 /dev/zero | tr '\\0' a; echo END"),
      farAway(),
    )
    expect(result.stdout.length).toBe(128 * 1024)
    expect(result.stdout.endsWith("aEND\n")).toBe(true)
  })

  it("ends the job and each process of its group at the wall-clock limit", async () => {
    const started = Date.now()
    const result = await runTaskJob(
      job("sleep 60 & echo $! > child.pid; wait", { timeoutMs: 1_000 }),
      farAway(),
    )
    expect(result.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(10_000)
    const child = Number(await readFile(join(cwd, "child.pid"), "utf8"))
    expect(alive(child)).toBe(false)
  })

  it("ends a process of the group that the job left when it exited", async () => {
    const result = await runTaskJob(
      job("sleep 60 > /dev/null 2>&1 & echo $! > child.pid; exit 0"),
      farAway(),
    )
    expect(result).toMatchObject({ exitCode: 0, timedOut: false })
    const child = Number(await readFile(join(cwd, "child.pid"), "utf8"))
    expect(alive(child)).toBe(false)
  })

  it("ends a process that left the group of the job before it returns", async () => {
    const result = await runTaskJob(
      // The process writes its own pid after setsid: setsid can fork.
      job(
        "setsid sh -c 'echo $$ > child.pid; exec sleep 60' > /dev/null 2>&1 & while [ ! -s child.pid ]; do sleep 0.01; done; exit 0",
      ),
      farAway(),
    )
    expect(result).toMatchObject({ exitCode: 0, timedOut: false })
    const child = Number(await readFile(join(cwd, "child.pid"), "utf8"))
    expect(alive(child)).toBe(false)
  })

  it("returns at once when a process that left the group holds the output", async () => {
    const started = Date.now()
    const result = await runTaskJob(
      job("setsid sleep 60 & echo out; exit 0"),
      farAway(),
    )
    expect(result).toMatchObject({ exitCode: 0, stdout: "out\n" })
    expect(Date.now() - started).toBeLessThan(3_000)
  })

  it("runs one job at a time", async () => {
    const first = runTaskJob(job("sleep 1"), farAway())
    await expect(runTaskJob(job("true"), farAway())).rejects.toThrow(
      /one at a time/,
    )
    expect(await first).toMatchObject({ exitCode: 0 })
  })

  it("ends the job at the end of the jobs of the run, before its own limit", async () => {
    const started = Date.now()
    const result = await runTaskJob(
      job("sleep 60", { timeoutMs: 120_000 }),
      Date.now() + 1_000,
    )
    expect(result.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it("starts no job after the end of the jobs of the run", async () => {
    const result = await runTaskJob(
      job("echo started > started.txt"),
      Date.now() - 1,
    )
    expect(result.timedOut).toBe(true)
    await expect(readFile(join(cwd, "started.txt"))).rejects.toThrow()
  })

  it("ends a SCIP job above its memory limit, and records its peak memory", async () => {
    const result = await runTaskJob(
      job(
        // About 200 MB in the memory of a child process of the job.
        "python3 -c 'import time; b = bytearray(200 * 1024 * 1024); time.sleep(60)'",
        { rssLimitMb: 100, timeoutMs: 30_000 },
      ),
      farAway(),
    )
    expect(result.overMemoryLimit).toBe(true)
    expect(result.timedOut).toBe(false)
    expect(result.peakRssMb).toBeGreaterThan(100)
  })
})
