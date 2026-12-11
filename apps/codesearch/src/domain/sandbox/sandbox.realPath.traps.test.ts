import { spawn } from "node:child_process"
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { createConnection } from "node:net"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { testDataFolder } from "../../test/dataFolders.js"
import { buildNoLandlockLauncher } from "../../test/noLandlockLauncher.js"
import { removeJobTrees } from "./ownership.js"

/*
 * ADR-079, decisions 8 and 9: the real start path and the real job path of
 * codesearch, in child processes of the image, as root with the six
 * capabilities of production. A launcher with a seccomp filter makes
 * `landlock_create_ruleset` fail for a whole process tree, as on a kernel
 * without Landlock.
 */

const src = join(import.meta.dirname, "..", "..")
let scratchDir: string
let launcher: string
const dataFolders: string[] = []

beforeAll(async () => {
  // The launcher and the child scripts; only root runs them.
  scratchDir = await mkdtemp("/var/tmp/ctxpipe-real-path-")
  launcher = buildNoLandlockLauncher(scratchDir)
})

afterAll(async () => {
  for (const path of dataFolders) await removeJobTrees([path])
  await rm(scratchDir, { recursive: true, force: true })
})

/**
 * The env of a codesearch child. By default, its data folders are in
 * `/data`, so the child takes the volume lock of the other test files.
 */
function childEnv(
  extra: Record<string, string> = {},
  dirs?: { repoCache: string; zoekt: string },
) {
  const { repoCache, zoekt } = dirs ?? {
    repoCache: testDataFolder("repo-cache-real-path"),
    zoekt: testDataFolder("zoekt-real-path"),
  }
  if (!dirs) dataFolders.push(repoCache, zoekt)
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    AUTH_SECRET: "trap-auth-secret-that-is-at-least-32-chars",
    REPO_CACHE_DIR: repoCache,
    ZOEKT_INDEX_DIR: zoekt,
    // A start with its own cache folders needs a data token (CTX-1898).
    CODESEARCH_DATA_TOKEN: "trap-data-token",
    ...extra,
  }
}

/** The checkout that a child script of `jobScript` prints. */
function checkoutOf(output: string): string {
  const path = /^CHECKOUT (.+)$/m.exec(output)?.[1]
  if (!path) throw new Error(`no checkout in the output:\n${output}`)
  return path
}

/** Runs `argv` to its end, or stops it when `stopWhen` becomes true. */
function runChild(
  argv: string[],
  env: Record<string, string>,
  stopWhen?: () => Promise<boolean>,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      cwd: join(src, ".."),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    let stopped = false
    child.stdout.on("data", (data) => (output += data))
    child.stderr.on("data", (data) => (output += data))
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000)
    const poll = setInterval(() => {
      void stopWhen?.().then((stop) => {
        if (stop && !stopped) {
          stopped = true
          child.kill("SIGKILL")
        }
      })
    }, 250)
    child.on("close", (code) => {
      clearTimeout(timer)
      clearInterval(poll)
      resolve({ code, output })
    })
  })
}

/** True when a process listens on `port` of the loopback address. */
function listens(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    socket.on("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.on("error", () => resolve(false))
  })
}

/**
 * Writes the child script `name`. The script prepares the scope of the org
 * and the repository in its argv, makes the checkout, prints its path, runs
 * `body`, and then stops and exits as the server does.
 */
async function jobScript(name: string, body: string): Promise<string> {
  const script = join(scratchDir, `${name}.ts`)
  await writeFile(
    script,
    `import { prepareRepositoryScope } from "${src}/domain/repositories/scopeLayout.ts"
import { repoCheckoutPath } from "${src}/domain/repositories/paths.ts"
import { runInCheckoutSandbox, stopSandbox } from "${src}/domain/sandbox/checkoutSandbox.ts"
const [orgId, repoId] = process.argv.slice(2)
const scopeGid = await prepareRepositoryScope(orgId, repoId)
const checkout = repoCheckoutPath(orgId, repoId, "default")
await (await import("node:fs/promises")).mkdir(checkout, { recursive: true })
console.log("CHECKOUT " + checkout)
const job = (argv: string[]) => runInCheckoutSandbox({ kind: "scip", orgId, scopeGid, read: [], write: [checkout], argv, cwd: checkout, env: { PATH: "/usr/bin:/bin" } })
${body}
// codesearch holds the volume lock until it exits: stop as the server does.
await stopSandbox()
process.exit(0)
`,
  )
  return script
}

describe("the start of codesearch", () => {
  /**
   * The env of a start, with a data volume of its own. The reset and the
   * removals of a start walk the folders beside REPO_CACHE_DIR, the indexer
   * cache too, so in `/data` they would change the folders of other test
   * files while those run. The lock file of this volume is a hard link of
   * the volume lock of `/data`: the start still waits for the jobs of the
   * other test files, and they wait for it.
   */
  async function startEnv(port: number) {
    const volume = testDataFolder("volume-real-path")
    dataFolders.push(volume)
    const repoCache = join(volume, "repo-cache")
    const zoekt = join(volume, "zoekt-index")
    for (const dir of [repoCache, zoekt]) await mkdir(dir, { mode: 0o711 })
    await writeFile("/data/.codesearch-lock", "", { flag: "a" })
    await link("/data/.codesearch-lock", join(volume, ".codesearch-lock"))
    return childEnv({ PORT: String(port) }, { repoCache, zoekt })
  }

  async function start(prefix: string[]) {
    const port = 39_000 + Math.floor(Math.random() * 1000)
    let listened = false
    const result = await runChild(
      [...prefix, "bun", join(src, "server.ts")],
      await startEnv(port),
      async () => (listened ||= await listens(port)),
    )
    return { ...result, listened }
  }

  it("takes requests when the self-test passes (control)", async () => {
    const result = await start([])
    expect(result.listened, result.output).toBe(true)
  }, 180_000)

  it("stops when the self-test of the sandbox fails, before it takes a request", async () => {
    const result = await start([launcher])
    expect(result.code, result.output).toBe(1)
    expect(result.output).toContain("codesearch.sandbox.self_test_failed")
    expect(result.listened).toBe(false)
  }, 180_000)
})

describe("a job of codesearch on a kernel without Landlock", () => {
  async function job(prefix: string[]) {
    const script = await jobScript(
      "closed",
      `try {
  await job(["sh", "-c", "touch ran"])
  console.log("JOB RAN")
} catch (error) {
  console.log("JOB REFUSED", error instanceof Error ? error.message : String(error))
}`,
    )
    const result = await runChild(
      [...prefix, "bun", script, "org_closed", "repo_closed"],
      childEnv(),
    )
    const ran = await stat(join(checkoutOf(result.output), "ran")).then(
      () => true,
      () => false,
    )
    return { output: result.output, ran }
  }

  it("runs the job when Landlock is there (control)", async () => {
    const result = await job([])
    expect(result.output, result.output).toContain("JOB RAN")
    expect(result.ran).toBe(true)
  }, 120_000)

  it("fails closed: the job does not run, and the result says unavailable", async () => {
    const result = await job([launcher])
    expect(result.output, result.output).toMatch(/JOB REFUSED .*unavailable/)
    expect(result.ran).toBe(false)
  }, 120_000)
})

describe("two codesearch tasks on one data volume", () => {
  // A rolling deploy: while one task has a job uid in use, the other takes
  // no uid, so two jobs with one uid never run at the same time. Each task
  // runs one job; `direct` runs the same command with no sandbox.
  async function twoTasks(mode: "sandbox" | "direct") {
    // Both tasks use the same data folders, as two tasks of one service.
    const env = childEnv()
    const command =
      "cut -d' ' -f1 /proc/uptime > start; id -u > uid; sleep 3; cut -d' ' -f1 /proc/uptime > end"
    const script = await jobScript(
      `task-${mode}`,
      `console.log("ASK", (await Bun.file("/proc/uptime").text()).split(" ")[0])
const exitCode = ${mode === "sandbox" ? `(await job(["sh", "-c", ${JSON.stringify(command)}])).exitCode` : `Bun.spawnSync(["sh", "-c", ${JSON.stringify(command)}], { cwd: checkout }).exitCode`}
console.log("EXIT", exitCode)`,
    )
    const first = runChild(["bun", script, "org_taska", "repo_taska"], env)
    await new Promise((done) => setTimeout(done, 300))
    const second = runChild(["bun", script, "org_taskb", "repo_taskb"], env)
    const results = await Promise.all([first, second])
    for (const result of results)
      expect(result.output, result.output).toContain("EXIT 0")
    const read = async (checkout: string, file: string) =>
      Number((await readFile(join(checkout, file), "utf8")).trim())
    const record = async ({ output }: { output: string }) => {
      const checkout = checkoutOf(output)
      return {
        checkout,
        ask: Number(/^ASK (\S+)$/m.exec(output)?.[1]),
        start: await read(checkout, "start"),
        end: await read(checkout, "end"),
        uid: await read(checkout, "uid"),
      }
    }
    const [one, two] = await Promise.all([
      record(results[0]),
      record(results[1]),
    ])
    // `a` is the job that started first.
    const [a, b] = one.start <= two.start ? [one, two] : [two, one]
    return { a, b }
  }

  it("run the same command at the same time without the sandbox (control)", async () => {
    const { a, b } = await twoTasks("direct")
    expect(a.start < b.end && b.start < a.end, JSON.stringify({ a, b })).toBe(
      true,
    )
  }, 240_000)

  it("never run jobs at the same time, also with the same job uid", async () => {
    const { a, b } = await twoTasks("sandbox")
    const record = JSON.stringify({ a, b })
    // The second task asked for its job while the first job ran, and its
    // job started only after the first job ended.
    expect(b.ask < a.end, record).toBe(true)
    expect(a.end <= b.start, record).toBe(true)
    expect(a.uid, record).toBeGreaterThan(0)
    expect(b.uid, record).toBe(a.uid)
    // Each file of the jobs went back to root.
    for (const { checkout } of [a, b])
      for (const file of ["start", "uid", "end"])
        expect((await stat(join(checkout, file))).uid).toBe(0)
  }, 240_000)
})

describe("a job that fights the reaper", () => {
  // The processes of the job uid that are left, in a child script: the job
  // writes its uid to `uid`. Counted when the job returns: no other job of
  // this process took the uid.
  const countLeft = `const { processesOf } = await import("${src}/test/processes.ts")
const uid = Number((await Bun.file(checkout + "/uid").text()).trim())
const left = (await processesOf(uid)).length`

  // When its main process ends, the job leaves a process in a new session,
  // a stopped process, and a loop that sends SIGCONT to each process that it
  // can signal.
  it("ends with each of its processes, and the uid is free again", async () => {
    const script = await jobScript(
      "fight",
      `const result = await job(["sh", "-c", "id -u > uid; setsid sleep 300 & (sleep 300 & kill -STOP $!); (while true; do kill -CONT -1 2>/dev/null; done) & sleep 1; u=$(id -u); n=0; for f in /proc/[0-9]*/status; do grep -qE \\"^Uid:[[:space:]]+$u[[:space:]]\\" $f 2>/dev/null && n=$((n+1)); done; echo $n > during"])
${countLeft}
const during = (await Bun.file(checkout + "/during").text()).trim()
console.log("DURING", during, "EXIT", result.exitCode, "LEFT", left)
const again = await job(["id", "-u"])
console.log("NEXT UID", again.stdout.trim())`,
    )
    const result = await runChild(
      ["bun", script, "org_fight", "repo_fight"],
      childEnv(),
    )
    // The job had its main shell, the loop, and the two sleeps, and more.
    const during = Number(/DURING (\d+)/.exec(result.output)?.[1])
    expect(during, result.output).toBeGreaterThanOrEqual(4)
    expect(result.output, result.output).toContain("EXIT 0 LEFT 0")
    expect(result.output).toMatch(/NEXT UID \d+/)
  }, 120_000)

  // codesearch holds the volume lock while it runs jobs; a job that had its
  // descriptor could unlock the data volume for a second task.
  it("gives a job no descriptor of the volume lock", async () => {
    const script = await jobScript(
      "lockfd",
      `const result = await job(["ls", "-l", "/proc/self/fd/"])
console.log("FDS", JSON.stringify(result.stdout), "EXIT", result.exitCode)`,
    )
    const result = await runChild(
      ["bun", script, "org_lockfd", "repo_lockfd"],
      childEnv(),
    )
    expect(result.output, result.output).toMatch(/FDS .* EXIT 0/)
    expect(result.output).not.toContain(".codesearch-lock")
  }, 120_000)

  it("ends a process that the job leaves stopped", async () => {
    const script = await jobScript(
      "stopped",
      `const result = await job(["sh", "-c", "id -u > uid; sleep 300 & kill -STOP $!; sleep 0.2; grep '^State:' /proc/$!/status > state"])
${countLeft}
const state = (await Bun.file(checkout + "/state").text()).trim()
console.log("STATE", state, "EXIT", result.exitCode, "LEFT", left)`,
    )
    const result = await runChild(
      ["bun", script, "org_stopped", "repo_stopped"],
      childEnv(),
    )
    // The process was stopped when the main process of the job ended.
    expect(result.output, result.output).toMatch(/STATE State:\s+T \(stopped\)/)
    expect(result.output, result.output).toMatch(/EXIT 0 LEFT 0$/m)
  }, 120_000)
})
