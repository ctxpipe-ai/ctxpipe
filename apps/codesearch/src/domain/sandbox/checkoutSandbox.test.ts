import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  CHECKOUT_SANDBOX_BINARY,
  createCheckoutSandbox,
  type SandboxJob,
  SandboxUnavailableError,
} from "./checkoutSandbox.js"
import { createJobUidPool } from "./jobUidPool.js"
import { createVolumeLock } from "./volumeLock.js"

// The start path with the real wrapper of the codesearch image, as root, in
// the codesearch image lane (ADR-079, decision 2).

const scopeGid = 2_000_011
let base = ""

beforeAll(async () => {
  base = await mkdtemp("/tmp/ctxpipe-checkout-sandbox-")
  await chmod(base, 0o711)
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

function sandbox(binary = CHECKOUT_SANDBOX_BINARY) {
  const pool = createJobUidPool(
    createVolumeLock(
      join(base, ".codesearch-lock"),
      async () => {},
      (reason) => {
        throw new Error(reason)
      },
    ),
    {
      scip: { first: 170_000, size: 1 },
      zoekt: { first: 170_010, size: 1 },
      astgrep: { first: 170_100, size: 2, perOrg: 1 },
    },
  )
  return { pool, run: createCheckoutSandbox({ pool, binary }) }
}

/** A scope folder (root:<scope gid> 0710) with a checkout and a job folder. */
async function scope(name: string) {
  const dir = join(base, name)
  const checkout = join(dir, "checkout")
  const job = join(dir, "job")
  await mkdir(join(job, "tmp"), { recursive: true })
  await mkdir(checkout)
  await writeFile(join(checkout, "main.txt"), "main")
  await chown(dir, 0, scopeGid)
  await chmod(dir, 0o710)
  return { dir, checkout, job }
}

function job(
  paths: { checkout: string; job: string },
  argv: string[],
  overrides: Partial<SandboxJob> = {},
): SandboxJob {
  return {
    kind: "scip",
    orgId: "org_a",
    scopeGid,
    read: [],
    write: [paths.checkout, paths.job],
    sockets: join(paths.job, "tmp"),
    argv,
    cwd: paths.checkout,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", ONLY: "1" },
    ...overrides,
  }
}

async function owner(path: string) {
  const stats = await lstat(path)
  return `${stats.uid}:${stats.gid}`
}

/** The live processes whose real uid is `uid`. */
async function processesOf(uid: number) {
  const pids: string[] = []
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const status = await readFile(`/proc/${entry}/status`, "utf8").catch(
      () => "",
    )
    if (
      /^Uid:\s+(\d+)/m.exec(status)?.[1] === String(uid) &&
      !/^State:\s+[ZX]/m.test(status)
    )
      pids.push(entry)
  }
  return pids
}

describe("runInCheckoutSandbox", () => {
  it("runs a writer as a job uid with its scope group, gives the written paths back to root, and frees the uid", async () => {
    const paths = await scope("writer")
    const { pool, run } = sandbox()

    const result = await run(
      job(paths, [
        "sh",
        "-c",
        "id -u; id -G; echo $ONLY $DATABASE_URL; cat main.txt; echo out > ../job/out.txt; stat -c %u main.txt",
      ]),
    )

    expect(result).toMatchObject({
      exitCode: 0,
      stdout: `170000\n170000 ${scopeGid}\n1\nmain170000\n`,
      timedOut: false,
      overMemoryLimit: false,
    })
    expect(await readFile(join(paths.job, "out.txt"), "utf8")).toBe("out\n")
    for (const path of [
      paths.checkout,
      join(paths.checkout, "main.txt"),
      join(paths.job, "out.txt"),
    ])
      expect(await owner(path)).toBe("0:0")
    expect(await pool.take("scip", "org_b")).toBe(170_000)
    await pool.give(170_000)
  })

  it("gives a reader only its job folder to write", async () => {
    const paths = await scope("reader")
    const { run } = sandbox()
    const result = await run(
      job(
        paths,
        ["sh", "-c", "cat main.txt; echo x > main.txt; echo y > ../job/y"],
        {
          kind: "astgrep",
          read: [paths.checkout],
          write: [paths.job],
        },
      ),
    )
    expect(result.stdout).toBe("main")
    expect(result.stderr).toContain("main.txt")
    expect(await readFile(join(paths.checkout, "main.txt"), "utf8")).toBe(
      "main",
    )
    expect(await owner(join(paths.job, "y"))).toBe("0:0")
  })

  it("reports the job's own exit code and output", async () => {
    const paths = await scope("exit")
    const { run } = sandbox()
    const result = await run(
      job(paths, [
        "sh",
        "-c",
        "echo to-stderr >&2; echo unavailable: fake; exit 7",
      ]),
    )
    expect(result).toMatchObject({
      exitCode: 7,
      stdout: "unavailable: fake\n",
      stderr: "to-stderr\n",
    })
  })

  it("stops the job at its time limit and ends each process that it left", async () => {
    const paths = await scope("timeout")
    const { run } = sandbox()
    const result = await run(
      job(paths, ["sh", "-c", "setsid sleep 300 & sleep 300"], {
        timeoutMs: 1_000,
      }),
    )
    expect(result).toMatchObject({ exitCode: 143, timedOut: true })
    expect(await processesOf(170_000)).toEqual([])
  })

  it("stops the job above its memory limit, summed over its processes", async () => {
    const paths = await scope("memory")
    const { run } = sandbox()
    const result = await run(
      job(
        paths,
        [
          "python3",
          "-I",
          "-c",
          "import time\nblock = bytearray(300 * 1024 * 1024)\nfor i in range(0, len(block), 4096): block[i] = 1\ntime.sleep(60)",
        ],
        { rssLimitMb: 100 },
      ),
    )
    expect(result.overMemoryLimit).toBe(true)
    expect(result.peakRssMb).toBeGreaterThan(100)
    expect(result.exitCode).toBe(143)
  })

  it("throws a sandbox-unavailable error when the job cannot start, and frees the uid", async () => {
    const paths = await scope("unavailable")
    const { pool, run } = sandbox()
    await expect(
      run(job(paths, ["sh", "-c", "touch ran"], { scopeGid: 5 })),
    ).rejects.toBeInstanceOf(SandboxUnavailableError)
    await expect(readdir(paths.checkout)).resolves.toEqual(["main.txt"])
    expect(await owner(paths.checkout)).toBe("0:0")
    expect(await pool.take("scip", "org_a")).toBe(170_000)
    await pool.give(170_000)
  })

  it.each([
    ["a newline in a path", { write: ["/data/a\ngroup 2000002\nread /data"] }],
    ["a carriage return in a path", { read: ["/data/a\r"] }],
    ["a NUL byte in a path", { sockets: "/data/a\0b" }],
    ["a newline in an env value", { env: { GOWORK: "/x\nread /tmp\nenv Z=" } }],
    ["a newline in an env name", { env: { "A\nread /tmp": "1" } }],
    ["a newline in the cwd", { cwd: "/data/a\nb" }],
  ] as const)(
    "refuses %s before it takes a uid or starts the wrapper",
    async (_, overrides) => {
      const paths = await scope(`inject-${Math.random().toString(36).slice(2)}`)
      const { pool, run } = sandbox()
      await expect(
        run(job(paths, ["true"], overrides as Partial<SandboxJob>)),
      ).rejects.toThrow("control character")
      // The uid was never taken: the next take gets the first uid.
      expect(await pool.take("scip", "org_a")).toBe(170_000)
      await pool.give(170_000)
    },
  )

  it("runs the reaper when the wrapper ends with no result", async () => {
    const paths = await scope("gone")
    // A wrapper that is gone before it writes a result; `reap` is the real one.
    const gone = join(base, "gone-wrapper")
    await writeFile(
      gone,
      `#!/bin/sh\nif [ "$1" = reap ]; then exec ${CHECKOUT_SANDBOX_BINARY} "$@"; fi\nexit 3\n`,
    )
    await chmod(gone, 0o755)
    const { pool, run } = sandbox(gone)
    await expect(run(job(paths, ["true"]))).rejects.toThrow(
      "ended with no result",
    )
    expect(await pool.take("scip", "org_a")).toBe(170_000)
    await pool.give(170_000)
  })
})
