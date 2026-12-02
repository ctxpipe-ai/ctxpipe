import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createConnection } from "node:net"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { testDataFolder } from "../../test/dataFolders.js"
import { removeJobTree } from "../../test/jobTrees.js"

/*
 * ADR-079, decisions 8 and 9: the real start path and the real job path of
 * codesearch, in child processes of the image, as root with the six
 * capabilities of production. A launcher with a seccomp filter makes
 * `landlock_create_ruleset` fail for a whole process tree, as on a kernel
 * without Landlock.
 */

const src = join(import.meta.dirname, "..", "..")
let root: string
let launcher: string
const dataFolders: string[] = []

beforeAll(async () => {
  // The launcher and the child scripts; only root runs them.
  root = await mkdtemp("/var/tmp/ctxpipe-real-path-")
  launcher = join(root, "no-landlock")
  await writeFile(
    `${launcher}.c`,
    `#include <errno.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <unistd.h>
int main(int argc, char **argv) {
  struct sock_filter f[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 444, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog p = {sizeof f / sizeof f[0], f};
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &p)) return 99;
  execvp(argv[1], argv + 1);
  return 98;
}
`,
  )
  expect(spawnSync("gcc", ["-o", launcher, `${launcher}.c`]).status).toBe(0)
})

afterAll(async () => {
  for (const path of dataFolders) await removeJobTree(path)
  await rm(root, { recursive: true, force: true })
})

/**
 * The env of a codesearch child. Its data folders are in `/data`, so the
 * child takes the volume lock of the other test files.
 */
function childEnv(extra: Record<string, string> = {}) {
  const repoCache = testDataFolder("repo-cache-real-path")
  const zoekt = testDataFolder("zoekt-real-path")
  dataFolders.push(repoCache, zoekt)
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    AUTH_SECRET: "trap-auth-secret-that-is-at-least-32-chars",
    REPO_CACHE_DIR: repoCache,
    ZOEKT_INDEX_DIR: zoekt,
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
): Promise<{ code: number | null; output: string; stopped: boolean }> {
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
      resolve({ code, output, stopped })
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
 * and the repository in its argv, makes the checkout, prints its path, and
 * then runs `body`.
 */
async function jobScript(name: string, body: string): Promise<string> {
  const script = join(root, `${name}.ts`)
  await writeFile(
    script,
    `import { prepareRepositoryScope } from "${src}/domain/repositories/scopeLayout.ts"
import { repoCheckoutPath } from "${src}/domain/repositories/paths.ts"
import { runInCheckoutSandbox } from "${src}/domain/sandbox/checkoutSandbox.ts"
const [orgId, repoId] = process.argv.slice(2)
const scopeGid = await prepareRepositoryScope(orgId, repoId)
const checkout = repoCheckoutPath(orgId, repoId, "default")
await (await import("node:fs/promises")).mkdir(checkout, { recursive: true })
console.log("CHECKOUT " + checkout)
${body}
`,
  )
  return script
}

describe("the start of codesearch", () => {
  async function start(prefix: string[]) {
    const port = 39_000 + Math.floor(Math.random() * 1000)
    let listened = false
    const result = await runChild(
      [...prefix, "bun", join(src, "server.ts")],
      childEnv({ PORT: String(port) }),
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
  await runInCheckoutSandbox({ kind: "scip", orgId, scopeGid, read: [], write: [checkout], argv: ["sh", "-c", "touch ran"], cwd: checkout, env: { PATH: "/usr/bin:/bin" } })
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
  })

  it("fails closed: the job does not run, and the result says unavailable", async () => {
    const result = await job([launcher])
    expect(result.output, result.output).toMatch(/JOB REFUSED .*unavailable/)
    expect(result.ran).toBe(false)
  })
})

describe("two codesearch tasks on one data volume", () => {
  // A rolling deploy: while one task has a job uid in use, the other takes
  // no uid, so two jobs with one uid never run at the same time.
  it("never run jobs at the same time, also with the same job uid", async () => {
    // Both tasks use the same data folders, as two tasks of one service.
    const env = childEnv()
    const script = await jobScript(
      "task",
      `const result = await runInCheckoutSandbox({ kind: "scip", orgId, scopeGid, read: [], write: [checkout], argv: ["sh", "-c", "cut -d' ' -f1 /proc/uptime > start; id -u > uid; sleep 2; cut -d' ' -f1 /proc/uptime > end"], cwd: checkout, env: { PATH: "/usr/bin:/bin" } })
console.log("EXIT", result.exitCode)`,
    )
    const first = runChild(["bun", script, "org_taska", "repo_taska"], env)
    await new Promise((done) => setTimeout(done, 300))
    const second = runChild(["bun", script, "org_taskb", "repo_taskb"], env)
    const results = await Promise.all([first, second])
    for (const result of results)
      expect(result.output, result.output).toContain("EXIT 0")
    const checkouts = results.map((result) => checkoutOf(result.output))
    const read = async (checkout: string, file: string) =>
      Number((await readFile(join(checkout, file), "utf8")).trim())
    const [a, b] = await Promise.all(
      checkouts.map(async (checkout) => ({
        start: await read(checkout, "start"),
        end: await read(checkout, "end"),
        uid: await read(checkout, "uid"),
      })),
    )
    if (!a || !b) throw new Error("no job record")
    // One job ended before the other started.
    expect(a.end <= b.start || b.end <= a.start, JSON.stringify({ a, b })).toBe(
      true,
    )
    for (const job of [a, b]) expect(job.uid).toBeGreaterThan(0)
    // Each file of the jobs went back to root.
    for (const checkout of checkouts)
      expect((await stat(join(checkout, "uid"))).uid).toBe(0)
  }, 240_000)
})

describe("a job that fights the reaper", () => {
  // When its main process ends, the job leaves a process in a new session,
  // a stopped process, and a loop that sends SIGCONT to each process that it
  // can signal.
  it("ends with each of its processes, and the uid is free again", async () => {
    const script = await jobScript(
      "fight",
      `const result = await runInCheckoutSandbox({ kind: "scip", orgId, scopeGid, read: [], write: [checkout], argv: ["sh", "-c", "id -u > uid; setsid sleep 300 & (sleep 300 & kill -STOP $!); (while true; do kill -CONT -1 2>/dev/null; done) & sleep 1; u=$(id -u); n=0; for f in /proc/[0-9]*/status; do grep -qE \\"^Uid:[[:space:]]+$u[[:space:]]\\" $f 2>/dev/null && n=$((n+1)); done; echo $n > during"], cwd: checkout, env: { PATH: "/usr/bin:/bin" } })
const { processesOf } = await import("${src}/test/processes.ts")
const uid = Number((await Bun.file(checkout + "/uid").text()).trim())
const left = (await processesOf(uid)).length
const during = (await Bun.file(checkout + "/during").text()).trim()
console.log("DURING", during, "EXIT", result.exitCode, "LEFT", left)
const again = await runInCheckoutSandbox({ kind: "scip", orgId, scopeGid, read: [], write: [checkout], argv: ["id", "-u"], cwd: checkout, env: { PATH: "/usr/bin:/bin" } })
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
})
