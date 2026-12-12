/**
 * The load check of the Zoekt shards of an index run (ADR-081, decision 2).
 * `zoekt-index` writes the shards before any job of the run, and the runner
 * puts them through a single-use URL, so they are not output of repository
 * code. But `zoekt-index` reads hostile file contents, and an upstream bug
 * can make a bad shard from them. One `zoekt-webserver` serves the shards of
 * all organizations. Its load of a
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
 * reads the private writable memory of the child (`VmData`) and kills it.
 * `VmData` less the fixed baseline of the runtime of `zoekt` is the memory
 * that the shard adds: the webserver keeps that part for each shard. A shard
 * fails when the child stops first (a crash, an exit, the address-space
 * limit), when the read fails, when its added memory is above the cap of a
 * shard, or when the time limit ends. The run fails when one shard fails, when
 * the sum of the added memory of its shards is above the cap of a run, or when
 * its time limit ends. The address-space limit stays as a backstop for the
 * peak in the load.
 */
import { access, mkdir, readFile, rm, symlink } from "node:fs/promises"
import { join } from "node:path"

import { spawnBrokerChild } from "../../utils/brokerSpawn.js"

/**
 * The limits of the load check. Measured in the codesearch image on
 * 2026-12-12, with `GOMAXPROCS=2` (the child gets it, so the threads and
 * their stacks do not depend on the host). Each value is the `VmData` at the
 * point where this check reads it, five tries for each shard:
 * - The baseline: the same load of a shard of one file gave 130 to 155 MiB
 *   (four sets of five tries). That is the runtime of `zoekt`, which the
 *   webserver has once. The baseline is 128 MiB, below each try, so that each
 *   try counts its full variation as added memory.
 * - The largest honest added memory: the largest real shards that we have
 *   (kubernetes, 289 MB; `zoekt-index` keeps a shard near 100 MB of text)
 *   added at most 27 MiB, and a shard of 200,000 small files (252 MB) at most
 *   39 MiB. The cap of a shard is 128 MiB, 3.3 times that. A shard whose load
 *   takes 256 MiB more added 266 to 287 MiB, and 1 GiB more about 1.02 GiB. A
 *   shard that takes 64 MiB more added 66 to 103 MiB and passes this cap; the
 *   cap of a run limits the sum.
 * - The largest run in production in the 14 days to 2026-12-12 had 3 shards
 *   (718 MB in all; 2290 runs). The cap of a run is 384 MiB, 3
 *   times the cap of a shard: that run passes even when each of its shards
 *   adds as much as the cap of a shard. At the largest honest value (39 MiB)
 *   it holds 9 shards; kubernetes (3 shards) added 64 MiB.
 * - The address space of the child: the load of the 289 MB shard needed 1.9
 *   GiB. The backstop is 4 GiB, which also holds a shard at the 1 GiB limit
 *   of the tarball.
 * - The load and the query of the 289 MB shard took 41 ms. A load stops
 *   after 30 s, and the check of a run after 5 min (a run can return up to
 *   1000 shards).
 */
export const SHARD_LOAD_LIMITS = {
  // Measured 2026-12-12 (Melbourne), one-file shard: 130 to 155 MiB. Below
  // each try, so the margin goes to the shard: each try counts as more.
  baselineDataKib: 128 * 1024,
  // Measured 2026-12-12 (Melbourne): at most 39 MiB added by an honest shard
  // (200,000 small files). Margin 3.3 times.
  shardDataKib: 128 * 1024,
  // Production 2026-11-28 to 2026-12-12 (Melbourne): at most 3 shards in one
  // run. Margin: 3 shards at the cap of a shard; 6 times kubernetes (64 MiB).
  runDataKib: 384 * 1024,
  // Measured 2026-12-12 (Melbourne): 1.9 GiB for the 289 MB shard. Margin 2.1
  // times; it also holds a shard at the 1 GiB file limit of the tarball.
  addressSpaceKib: 4 * 1024 * 1024,
  // Measured 2026-12-12 (Melbourne): 41 ms for the 289 MB shard. Margin: a
  // slow host; the run limit bounds the sum.
  loadMs: 30_000,
  // A run can return up to 1000 shards; production had at most 3.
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
      const added = Math.max(0, data - limits.baselineDataKib)
      if (added > limits.shardDataKib) return "shard_memory"
      total += added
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
      // Under memory pressure the kernel stops this child first, and not
      // the webserver or the broker. `ulimit -v` counts KiB. `exec` keeps
      // the pid of the child.
      'echo 1000 > /proc/self/oom_score_adj && ulimit -v "$0" && exec zoekt -shard "$1" -cpu_profile "$2" -profile_time 60s "$3"',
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
