import { execFileSync, spawn } from "node:child_process"
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterAll, describe, expect, it, vi } from "vitest"

import { withCheckoutLock } from "./checkoutLock.js"
import { ensureCheckoutWorktree } from "./worktrees.js"

// The lock of a checkout (CTX-1922): a broker git command that changes a
// checkout never runs while a job that can write that checkout runs, also
// across two processes on one volume. The `flock` part needs Linux: this
// file runs in the codesearch image.

// The lock files go to `<REPO_CACHE_DIR>/.checkout-locks`: a temporary repo
// cache, set before the modules read it. The other processes inherit it.
const root = vi.hoisted(() => {
  const path = `${process.env["TMPDIR"] ?? "/tmp"}/checkout-lock-${process.pid}-${Date.now()}`
  process.env["REPO_CACHE_DIR"] = path
  return path
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "a",
  GIT_AUTHOR_EMAIL: "a@example.com",
  GIT_COMMITTER_NAME: "a",
  GIT_COMMITTER_EMAIL: "a@example.com",
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" })
}

/**
 * A process that waits for the lock of `path` and prints when it has it. It
 * has its own process group, as the processes of a container.
 */
function otherProcess(path: string, holdMs: number) {
  const module = join(import.meta.dirname, "checkoutLock.ts")
  const child = spawn(
    "bun",
    [
      "-e",
      `const { withCheckoutLock } = await import(${JSON.stringify(module)})
await withCheckoutLock(${JSON.stringify(path)}, async () => {
  console.log("locked")
  await new Promise((done) => setTimeout(done, ${holdMs}))
})`,
    ],
    { stdio: ["ignore", "pipe", "inherit"], detached: true },
  )
  let output = ""
  child.stdout.on("data", (data) => (output += data))
  const exited = new Promise<void>((done) => child.on("close", () => done()))
  return { child, exited, locked: () => output.includes("locked") }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function until(condition: () => boolean, ms = 20_000) {
  const end = Date.now() + ms
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out")
    await sleep(20)
  }
}

describe("withCheckoutLock", () => {
  it("keeps the broker git commands of a checkout out of a job of that checkout", async () => {
    // Commit 1 has src/f*.txt, commit 2 has src/g*.txt. A folder outside
    // the checkout holds its own f*.txt.
    const source = join(root, "race", "source")
    mkdirSync(join(source, "src"), { recursive: true })
    git(source, "init", "-q", "-b", "main")
    for (let i = 1; i <= 200; i++)
      writeFileSync(join(source, "src", `f${i}.txt`), `x${i}\n`)
    git(source, "add", ".")
    git(source, "commit", "-qm", "c1")
    const c1 = git(source, "rev-parse", "HEAD").trim()
    git(source, "rm", "-q", "src/f*.txt")
    mkdirSync(join(source, "src"), { recursive: true })
    for (let i = 1; i <= 200; i++)
      writeFileSync(join(source, "src", `g${i}.txt`), `y${i}\n`)
    git(source, "add", ".")
    git(source, "commit", "-qm", "c2")
    const c2 = git(source, "rev-parse", "HEAD").trim()
    const other = join(root, "race", "outside", "src")
    mkdirSync(other, { recursive: true })
    for (let i = 1; i <= 200; i++)
      writeFileSync(join(other, `f${i}.txt`), `B${i}\n`)
    const otherBefore = readdirSync(other)
      .sort()
      .map((name) => `${name}:${readFileSync(join(other, name), "utf8")}`)
    const sharedPath = join(root, "race", "shared.git")
    git(root, "clone", "-q", "--bare", source, sharedPath)
    const checkoutPath = join(root, "race", "checkouts", "default")
    mkdirSync(join(root, "race", "checkouts"))
    await ensureCheckoutWorktree({ sharedPath, checkoutPath, sha: c1 })

    // The job changes its checkout in a loop. It ends (its process is
    // killed) before it gives the lock back, as the reaper ends a job.
    const swapper = `
import os, sys
co = sys.argv[1]
os.symlink(sys.argv[2], co + "/.lnk")
while True:
    try:
        os.rename(co + "/src", co + "/.dir")
        os.rename(co + "/.lnk", co + "/src")
        os.rename(co + "/src", co + "/.lnk")
        os.rename(co + "/.dir", co + "/src")
    except OSError:
        if not os.path.lexists(co + "/.lnk"):
            os.symlink(sys.argv[2], co + "/.lnk")
`
    let jobStarted: () => void = () => {}
    const started = new Promise<void>((done) => (jobStarted = done))
    const job = withCheckoutLock(checkoutPath, async () => {
      const child = spawn(
        "python3",
        ["-I", "-c", swapper, checkoutPath, other],
        {
          stdio: "ignore",
        },
      )
      jobStarted()
      await sleep(3000)
      const exited = new Promise((done) => child.on("close", done))
      child.kill("SIGKILL")
      await exited
    })
    await started
    // The broker switches the checkout between the two commits.
    let switches = 0
    const broker = (async () => {
      for (let round = 0; round < 150; round++)
        for (const sha of [c2, c1])
          await ensureCheckoutWorktree({ sharedPath, checkoutPath, sha }).then(
            () => switches++,
            () => undefined,
          )
    })()
    await Promise.all([job, broker])

    // The broker did switch the checkout: it waited for the job, and each
    // switch then ended at its commit.
    expect(switches).toBe(300)
    expect(git(checkoutPath, "rev-parse", "HEAD").trim()).toBe(c1)

    const otherAfter = readdirSync(other)
      .sort()
      .map((name) => `${name}:${readFileSync(join(other, name), "utf8")}`)
    expect(otherAfter).toEqual(otherBefore)
  }, 120_000)

  it("makes a second process wait until the first gives the lock back", async () => {
    const path = join(root, "two-processes", "checkouts", "default")
    let release: () => void = () => {}
    let holding = false
    const held = withCheckoutLock(path, () => {
      holding = true
      return new Promise<void>((done) => (release = done))
    })
    await until(() => holding)
    const second = otherProcess(path, 0)
    await sleep(500)
    expect(second.locked()).toBe(false)
    release()
    await held
    await until(second.locked)
    await second.exited
  }, 30_000)

  it("keeps the lock after the process that holds it is killed, until its container ends", async () => {
    const path = join(root, "killed", "checkouts", "default")
    const first = otherProcess(path, 60_000)
    await until(first.locked)
    let locked = false
    const second = withCheckoutLock(path, async () => {
      locked = true
    })
    await sleep(500)
    expect(locked).toBe(false)
    // codesearch ends, but the jobs of its container can still run.
    first.child.kill("SIGKILL")
    await first.exited
    await sleep(500)
    expect(locked).toBe(false)
    // The container ends: each of its processes ends.
    process.kill(-(first.child.pid ?? 0), "SIGKILL")
    await second
    expect(locked).toBe(true)
  }, 30_000)
})
