import { spawnSync } from "node:child_process"
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises"
import { basename, join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { VOLUME_LOCK_PATH } from "../../config/paths.js"
import { processesOf } from "../../test/processes.js"
import {
  createCheckoutSandbox,
  type SandboxJob,
  SandboxUnavailableError,
} from "./checkoutSandbox.js"
import { createJobUidPool, JOB_UID_PARTS } from "./jobUidPool.js"
import { CHECKOUT_SANDBOX_BINARY, removeJobTrees } from "./ownership.js"
import { createVolumeLock } from "./volumeLock.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// The start path with the real wrapper of the codesearch image, as root, in
// the codesearch image lane (ADR-079, decision 2).

const scopeGid = 2_000_011
const scipUid = JOB_UID_PARTS.scip.first
let base = ""

beforeAll(async () => {
  base = await mkdtemp("/tmp/ctxpipe-checkout-sandbox-")
  await chmod(base, 0o711)
})

afterAll(async () => {
  await removeJobTrees([base])
})

/** The volume locks of this file: each is held until the file ends. */
const held = new Map<string, Promise<void>>()

/**
 * A sandbox with its own pool. Its lock is the lock of the data volume, which
 * this file then holds until it ends, as codesearch does: no reap of another
 * test file ends a job of this pool. After a fatal error, the pool keeps its
 * uid, as codesearch does until it exits: a test of a fatal error gives a
 * lock of its own, and starts no job process.
 */
function sandbox(
  binary = CHECKOUT_SANDBOX_BINARY,
  lockPath = VOLUME_LOCK_PATH,
) {
  const hold = () => {
    let lock = held.get(lockPath)
    if (!lock) {
      lock = createVolumeLock(lockPath).lock()
      held.set(lockPath, lock)
    }
    return lock
  }
  const pool = createJobUidPool(hold, {
    // The SCIP uid of production: only it gets the scratch grant (`grants.rs`).
    scip: JOB_UID_PARTS.scip,
    zoekt: { first: 170_010, size: 1 },
    astgrep: { first: 170_100, size: 2, perOrg: 1 },
  })
  const fatal: Error[] = []
  const run = createCheckoutSandbox({
    pool,
    binary,
    // Production exits here; the test records the error and rejects.
    onFatal: async (error) => {
      fatal.push(error)
      throw error
    },
  })
  return { pool, run, fatal }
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
    argv,
    cwd: paths.checkout,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", ONLY: "1" },
    ...overrides,
  }
}

/** The entries of /dev/shm whose name starts with the name of `prefix`. */
async function shmEntries(prefix: string) {
  const start = Buffer.from(basename(prefix))
  const entries = await readdir("/dev/shm", { encoding: "buffer" })
  return entries.filter((entry) =>
    entry.subarray(0, start.length).equals(start),
  )
}

async function owner(path: string) {
  const stats = await lstat(path)
  return `${stats.uid}:${stats.gid}`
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
      stdout: `${scipUid}\n${scipUid} ${scopeGid}\n1\nmain${scipUid}\n`,
      overMemoryLimit: false,
    })
    expect(await readFile(join(paths.job, "out.txt"), "utf8")).toBe("out\n")
    for (const path of [
      paths.checkout,
      join(paths.checkout, "main.txt"),
      join(paths.job, "out.txt"),
    ])
      expect(await owner(path)).toBe("0:0")
    expect(await pool.take("scip", "org_b")).toBe(scipUid)
    await pool.give(scipUid)
  })

  // A walk by full path fails on a tree deeper than PATH_MAX: codesearch
  // would exit after the job, and the recovery would fail at each start.
  it("gives each entry of a tree deeper than PATH_MAX that the job made back to root, with no fatal error", async () => {
    const paths = await scope("deep")
    const { pool, run, fatal } = sandbox()
    const result = await run(
      job(paths, [
        "python3",
        "-c",
        `import os\nos.chdir("../job")\nfor _ in range(1400):\n    os.mkdir("ddd", 0o700)\n    os.chdir("ddd")\nopen("f", "w").write("x")`,
      ]),
    )

    expect(result).toMatchObject({ exitCode: 0, stderr: "" })
    expect(fatal).toEqual([])
    // One character for each entry: the full paths are too long for the
    // output buffer of spawnSync.
    const entries = (...test: string[]) =>
      spawnSync("find", [paths.job, ...test, "-printf", "."], {
        encoding: "utf8",
      }).stdout.length
    expect(entries()).toBe(1400 + 3)
    expect(entries("(", "!", "-uid", "0", "-o", "!", "-gid", "0", ")")).toBe(0)
    expect(await pool.take("scip", "org_b")).toBe(scipUid)
    await pool.give(scipUid)
  })

  it("starts no wrapper when the cwd of the job is a symlink that an earlier job put there", async () => {
    const paths = await scope("cwd-link")
    const outside = join(base, "outside-cwd")
    await mkdir(outside)
    await symlink(outside, join(paths.checkout, "build"))
    const { run, pool } = sandbox()
    await expect(
      run(job(paths, ["true"], { cwd: join(paths.checkout, "build") })),
    ).rejects.toThrow("the cwd of the job is not a real folder in its grants")
    // The uid goes back to the pool, and the files go back to root.
    expect(await owner(paths.checkout)).toBe("0:0")
    expect(await pool.take("scip", "org_b")).toBe(scipUid)
    await pool.give(scipUid)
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

  it("gives /dev/shm only to a SCIP job that asks for the shared folder, and refuses a reader that asks for it", async () => {
    const paths = await scope("scratch")
    const { run } = sandbox()
    const tryShm = (overrides: Partial<SandboxJob>) =>
      run(
        job(
          paths,
          [
            "sh",
            "-c",
            'f=/dev/shm/checkout-sandbox-unit-$(id -u); echo x > "$f" && echo made; rm -f "$f"',
          ],
          overrides,
        ),
      )

    expect((await tryShm({ scratch: true })).stdout).toBe("made\n")
    expect((await tryShm({})).stdout).toBe("")
    const reader = await tryShm({
      kind: "astgrep",
      read: [paths.checkout],
      write: [paths.job],
    })
    expect(reader.stdout).toBe("")
    expect(reader.stderr).toContain("/dev/shm")
    // A reader job with the scratch flag is an error of the caller: one
    // SCIP job runs at a time, and a reader can run beside it.
    await expect(
      tryShm({
        kind: "astgrep",
        read: [paths.checkout],
        write: [paths.job],
        scratch: true,
      }),
    ).rejects.toThrow("only a SCIP job gets the scratch grant")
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

  // RSS does not count a page in /dev/shm, and no listing shows a file that
  // the job removed but holds open, or a file with no name. The counts of
  // the file system hold each of them.
  it.each([
    ["a file there", `fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)`],
    [
      "a file that the job removed but holds open",
      `fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600); os.unlink(path)`,
    ],
    [
      "a file with no name",
      `fd = os.open("/dev/shm", os.O_TMPFILE | os.O_RDWR, 0o600)`,
    ],
  ])(
    "counts %s in /dev/shm against the memory limit of the job, and the reaper removes it",
    async (_, open) => {
      const paths = await scope(`shm-memory-${open.length}`)
      const { run } = sandbox()
      const result = await run(
        job(
          paths,
          [
            "python3",
            "-I",
            "-c",
            `import os, time
path = "/dev/shm/checkout-sandbox-memory-%d" % os.getuid()
print(path, flush=True)
${open}
os.write(fd, b"\\0" * 41943040)
time.sleep(20)`,
          ],
          { rssLimitMb: 20, scratch: true },
        ),
      )
      expect(result.overMemoryLimit, result.stderr).toBe(true)
      expect(result.peakRssMb).toBeGreaterThan(20)
      expect(result.exitCode).toBe(143)
      expect(await shmEntries(result.stdout.trim())).toEqual([])
    },
  )

  // The reaper lists /dev/shm as bytes, so a name that is not UTF-8 goes too.
  it.each([
    ["ASCII names", ""],
    ["names that are not UTF-8", "$(printf '\\377')"],
  ] as const)(
    "ends a job that makes more files in /dev/shm than an indexer needs, with %s, and the reaper removes them",
    async (_, suffix) => {
      const paths = await scope(`shm-entries-${suffix.length}`)
      const { run } = sandbox()
      const result = await run(
        job(
          paths,
          [
            "sh",
            "-c",
            `p=/dev/shm/checkout-sandbox-entries-$(id -u)-${suffix}; echo "/dev/shm/checkout-sandbox-entries-$(id -u)"; i=0; while [ $i -lt 5000 ]; do : > "$p-$i"; i=$((i+1)); done; sleep 20`,
          ],
          { rssLimitMb: 10_000, scratch: true },
        ),
      )
      expect(result.overMemoryLimit).toBe(true)
      expect(result.exitCode).toBe(143)
      expect(await shmEntries(result.stdout.trim())).toEqual([])
    },
  )

  // RSS does not count a page of a memfd that no process maps, and the
  // memfd is on no folder that the watch counts. So no job makes a memfd:
  // the filter refuses it, as it refuses a socket.
  it("refuses a memfd to a SCIP job, so that no unmapped memfd holds memory past its limit", async () => {
    const paths = await scope("memfd")
    const { run } = sandbox()
    const result = await run(
      job(
        paths,
        [
          "python3",
          "-I",
          "-c",
          `import os, time
try:
    fd = os.memfd_create("queue")
except PermissionError:
    print("memfd refused", flush=True)
    raise SystemExit(0)
os.write(fd, b"\\0" * 41943040)
print("memfd holds 40 MB", flush=True)
time.sleep(20)`,
        ],
        { rssLimitMb: 20 },
      ),
    )
    expect(
      { stdout: result.stdout, exitCode: result.exitCode },
      result.stderr,
    ).toEqual({ stdout: "memfd refused\n", exitCode: 0 })
  })

  it("ends a SCIP job when a memory poll fails, and the poll error does not escape", async () => {
    const paths = await scope("poll-fails")
    const { run } = sandbox()
    const sleeping = async () => {
      for (const pid of await readdir("/proc")) {
        const argv = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(
          () => "",
        )
        if (argv === "sleep\u000020.4321\u0000") return true
      }
      return false
    }
    // A real fault: while the job runs, /dev/shm loses its sticky bit, so the
    // count of the memory poll no longer holds and the poll fails. Only a
    // scratch job uses /dev/shm, and this file holds the data volume lock
    // from its first job until its end, so no other job sees the mode. The
    // mode is set back after the job.
    let mode: number | undefined
    const started = Date.now()
    const result = run(
      job(paths, ["sleep", "20.4321"], {
        rssLimitMb: 10_000,
        scratch: true,
      }),
    )
    try {
      while (!(await sleeping()))
        await new Promise((resolve) => setTimeout(resolve, 5))
      mode = (await lstat("/dev/shm")).mode & 0o7777
      await chmod("/dev/shm", 0o777)
      await result.catch(() => undefined)
    } finally {
      if (mode !== undefined) await chmod("/dev/shm", mode)
    }

    await expect(result).resolves.toMatchObject({ exitCode: 143 })
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  it("ends a job over its wall-clock limit through the wrapper, and frees the uid", async () => {
    const paths = await scope("timeout")
    const { run, pool } = sandbox()
    const started = Date.now()
    // A child of the job too: the wrapper ends each process of the job.
    const result = await run(
      job(paths, ["sh", "-c", "sleep 60 & sleep 60"], { timeoutMs: 500 }),
    )
    expect(result.timedOut).toBe(true)
    expect(result.exitCode).toBe(143)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(await pool.take("scip", "org_b")).toBe(scipUid)
    await pool.give(scipUid)
  })

  it("throws a sandbox-unavailable error when the job cannot start, and frees the uid", async () => {
    const paths = await scope("unavailable")
    const { pool, run } = sandbox()
    await expect(
      run(job(paths, ["sh", "-c", "touch ran"], { scopeGid: 5 })),
    ).rejects.toBeInstanceOf(SandboxUnavailableError)
    await expect(readdir(paths.checkout)).resolves.toEqual(["main.txt"])
    expect(await owner(paths.checkout)).toBe("0:0")
    expect(await pool.take("scip", "org_a")).toBe(scipUid)
    await pool.give(scipUid)
  })

  it.each([
    ["a newline in a path", { write: ["/data/a\ngroup 2000002\nread /data"] }],
    ["a carriage return in a path", { read: ["/data/a\r"] }],
    ["a NUL byte in a path", { write: ["/data/a\0b"] }],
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
      expect(await pool.take("scip", "org_a")).toBe(scipUid)
      await pool.give(scipUid)
    },
  )

  it("runs the reaper when the wrapper ends with no result, also when a process of the job holds the output pipes", async () => {
    const paths = await scope("gone")
    // A wrapper that is gone before it writes a result, and leaves a process
    // of the job uid that holds stdout and stderr; `reap` is the real one.
    // As in the real wrapper, the job does not get the grant and status
    // pipes (fd 3 and 4).
    const gone = join(base, "gone-wrapper")
    await writeFile(
      gone,
      `#!/bin/sh
if [ "$1" = reap ]; then exec ${CHECKOUT_SANDBOX_BINARY} "$@"; fi
setpriv --reuid ${scipUid} --regid ${scipUid} --clear-groups setsid sleep 300 3>&- 4>&- &
exit 3
`,
    )
    await chmod(gone, 0o755)
    const { pool, run } = sandbox(gone)
    await expect(run(job(paths, ["true"]))).rejects.toThrow(
      "ended with no result",
    )
    expect(await processesOf(scipUid)).toEqual([])
    expect(await pool.take("scip", "org_a")).toBe(scipUid)
    await pool.give(scipUid)
  })

  it("keeps the uid, starts no other job, and calls onFatal when the reaper cannot start", async () => {
    const paths = await scope("noreaper")
    // A wrapper that is gone with no result, and a reaper that cannot start.
    const broken = join(base, "broken-wrapper")
    await writeFile(
      broken,
      `#!/bin/sh
if [ "$1" = reap ]; then exit 126; fi
exit 3
`,
    )
    await chmod(broken, 0o755)
    const { run, fatal } = sandbox(broken, join(base, "noreaper.lock"))
    await expect(run(job(paths, ["true"]))).rejects.toThrow("reaper")
    await expect(run(job(paths, ["true"]))).rejects.toThrow("reaper")
    expect(fatal).toHaveLength(2)
  })

  it("starts no wrapper for a job that waited for its uid when a fatal error came", async () => {
    const paths = await scope("waiting")
    const other = await scope("fatal")
    const starts = join(base, "starts.log")
    const started = join(base, "holding-started")
    const release = join(base, "holding-release")
    // A `hold` job holds its uid until the test releases it, and ends with
    // exit 0, with no job process; each other job has a wrapper that is gone
    // with no result, and a reaper that cannot start.
    const mixed = join(base, "mixed-wrapper")
    await writeFile(
      mixed,
      `#!/bin/sh
if [ "$1" = reap ]; then exit 126; fi
echo "$*" >>${starts}
case "$*" in *hold*)
  touch ${started}
  while [ ! -e ${release} ]; do sleep 0.05; done
  echo "exit 0" >&4; exit 0;;
esac
exit 3
`,
    )
    await chmod(mixed, 0o755)
    const { run, fatal } = sandbox(mixed, join(base, "waiting.lock"))
    // The one SCIP uid is in use: its wrapper runs before the fatal error
    // comes. A job that has not started its wrapper fails at a fatal error.
    const holding = run(job(paths, ["hold"]))
    let waiting: Promise<unknown> | undefined
    try {
      await vi.waitFor(() => lstat(started), { timeout: 10_000 })
      // The waiting job waits for the uid.
      waiting = run(job(paths, ["echo", "waited"]))
      await expect(
        run(job(other, ["true"], { kind: "astgrep" })),
      ).rejects.toThrow("reaper")
    } finally {
      // Also on a failed step: no holding wrapper stays.
      await writeFile(release, "")
    }

    await expect(holding).resolves.toMatchObject({ exitCode: 0 })
    await expect(waiting).rejects.toThrow("reaper")
    expect(fatal).toHaveLength(2)
    expect(await readFile(starts, "utf8")).not.toContain("waited")
  })
})
