/**
 * The load check of the Zoekt shards of an index run (ADR-081, decision 2).
 * The run writes its shards in the sandbox, so their bytes are hostile: a
 * tenant with root in the VM holds the upload URLs and can write any bytes.
 * One `zoekt-webserver` serves the shards of all organizations. Its load of a
 * shard has no `recover()` (zoekt 596c362f, `search/shards.go`, `loadShard`),
 * and it keeps the memory that the load of each shard takes. So a shard that
 * panics on load, or that takes much memory, harms the search of all
 * organizations.
 *
 * The broker first loads each new shard with the upstream `zoekt` command of
 * the same commit, which loads a shard with the same calls
 * (`index.NewIndexFile`, `index.NewSearcher`) and then runs one query. After
 * the first query, `-cpu_profile` makes the file of the profile and
 * `-profile_time` keeps the child up: then the load has ended, and the broker
 * reads the private writable memory of the child (`VmData`) and kills it. A
 * shard fails when the child stops first (a crash, an exit, the address-space
 * limit), when the read fails, when `VmData` is above the cap of a shard, or
 * when the time limit ends. The run fails when one shard fails, when the sum
 * of `VmData` of its shards is above the cap of a run, or when its time limit
 * ends. The address-space limit stays as a backstop for the peak in the load.
 */
import { access, mkdir, readFile, rm, symlink } from "node:fs/promises"
import { join } from "node:path"

import { spawnBrokerChild } from "../../utils/brokerSpawn.js"

/**
 * The limits of the load check. Measured in the codesearch image on
 * 2026-12-12, with `GOMAXPROCS=2` (the child gets it, so the threads and
 * their stacks do not depend on the host). Each value is the `VmData` at
 * the point where this check reads it, five tries for each shard:
 * - The `VmData` of the child is mostly the runtime of `zoekt`: 130 to 155
 *   MiB with a shard of one file. The largest real shards that we have
 *   (kubernetes, 289 MB; `zoekt-index` keeps a shard near 100 MB of text)
 *   gave at most 155 MiB. The cap of a shard is 256 MiB, 1.65 times the
 *   largest honest value. A shard whose load takes 256 MiB more gave about
 *   405 MiB, and 1 GiB more about 1.17 GiB. A shard that takes less than
 *   about 100 MiB more passes this cap; the cap of a run limits the sum.
 * - The largest honest run that we have is kubernetes: 3 shards, a sum of
 *   448 MiB (nextjs: 2 shards, 289 MiB). The cap of a run is 1.5 GiB, 3.4
 *   times that sum. Each load counts the runtime of the child, so the cap
 *   holds about 10 honest shards (about 1 GB of text).
 * - The address space of the child: the load of the 289 MB shard needed 1.9
 *   GiB. The backstop is 4 GiB, which also holds a shard at the 1 GiB limit
 *   of the tarball.
 * - The load and the query of the 289 MB shard took 41 ms. A load stops
 *   after 30 s, and the check of a run after 5 min (a run can return up to
 *   1000 shards).
 */
export const SHARD_LOAD_LIMITS = {
  shardDataKib: 256 * 1024,
  runDataKib: 1536 * 1024,
  addressSpaceKib: 4 * 1024 * 1024,
  loadMs: 30_000,
  runMs: 5 * 60_000,
}

/** The result of the check of the shards of a run. */
export type ShardLoadResult =
  | "ok"
  | "load_failed"
  | "shard_memory"
  | "run_memory"
  | "time"

/** The checks of this process, one after the other (they share its host). */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Checks each shard, one at a time, in the order of `shards`. `workDir` must
 * not exist: this function makes it, and removes it at the end. The child
 * starts in it, with a link to the shard under a plain name, so that its argv
 * holds no data path and no id (ADR-079, decision 7).
 */
export function shardsLoad(
  shards: readonly string[],
  workDir: string,
  limits: typeof SHARD_LOAD_LIMITS = SHARD_LOAD_LIMITS,
): Promise<ShardLoadResult> {
  const result = queue.then(() => checkShards(shards, workDir, limits))
  queue = result.catch(() => undefined)
  return result
}

async function checkShards(
  shards: readonly string[],
  workDir: string,
  limits: typeof SHARD_LOAD_LIMITS,
): Promise<ShardLoadResult> {
  const deadline = Date.now() + limits.runMs
  await mkdir(workDir, { mode: 0o700 })
  try {
    let total = 0
    for (const [index, shard] of shards.entries()) {
      const timeMs = Math.min(limits.loadMs, deadline - Date.now())
      if (timeMs <= 0) return "time"
      await symlink(shard, join(workDir, `${index}.zoekt`))
      const data = await loadData(index, workDir, timeMs, limits)
      if (data === "time" || data === "load_failed") return data
      if (data > limits.shardDataKib) return "shard_memory"
      total += data
      if (total > limits.runDataKib) return "run_memory"
    }
    return "ok"
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

/** The `VmData` (KiB) of the child after the load of shard `index`. */
async function loadData(
  index: number,
  cwd: string,
  timeMs: number,
  limits: typeof SHARD_LOAD_LIMITS,
): Promise<number | "time" | "load_failed"> {
  const profile = join(cwd, `${index}.prof`)
  const child = spawnBrokerChild(
    [
      "sh",
      "-c",
      // `ulimit -v` counts KiB. `exec` keeps the pid of the child.
      'ulimit -v "$0" && exec zoekt -shard "$1" -cpu_profile "$2" -profile_time 60s "$3"',
      String(limits.addressSpaceKib),
      `${index}.zoekt`,
      `${index}.prof`,
      // One fixed query: the load reads the whole index, the query its
      // postings.
      "ctxpipe-shard-load-test",
    ],
    {
      cwd,
      env: { PATH: process.env.PATH ?? "", GOMAXPROCS: "2" },
      stdio: "ignore",
    },
  )
  let gone = false
  const closed = new Promise<void>((resolve) => {
    child.on("close", () => {
      gone = true
      resolve()
    })
    child.on("error", () => {
      gone = true
      resolve()
    })
  })
  const end = Date.now() + timeMs
  try {
    while (Date.now() < end) {
      // The child ended before the read: a crash, an exit or a limit.
      if (gone || child.pid === undefined) return "load_failed"
      if (
        await access(profile).then(
          () => true,
          () => false,
        )
      ) {
        const data = await vmDataKib(child.pid)
        return data === undefined || gone ? "load_failed" : data
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return "time"
  } finally {
    child.kill("SIGKILL")
    await closed
  }
}

/** `VmData` of `/proc/<pid>/status`, or undefined when it cannot be read. */
async function vmDataKib(pid: number): Promise<number | undefined> {
  const status = await readFile(`/proc/${pid}/status`, "utf8").catch(
    () => undefined,
  )
  const match = status?.match(/^VmData:\s+(\d+) kB$/m)
  return match ? Number(match[1]) : undefined
}
