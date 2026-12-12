/**
 * The load test of the Zoekt shards of an index run (ADR-081, decision 2).
 * The run writes its shards in the sandbox, so their bytes are hostile: a
 * tenant with root in the VM holds the upload URLs and can write any bytes.
 * One `zoekt-webserver` serves the shards of all organizations, and its load
 * of a shard has no `recover()` (zoekt 596c362f, `search/shards.go`,
 * `loadShard`): a shard that panics on load stops the search of all
 * organizations. So the broker first loads each new shard with the upstream
 * `zoekt` command of the same commit, which loads a shard with the same calls
 * (`index.NewIndexFile`, `index.NewSearcher`) and runs one query. It runs in
 * a child process with an address-space limit and a time limit. A crash, an
 * exit code that is not 0, a signal or the time limit refuses the shard.
 */
import { mkdir, rm, symlink } from "node:fs/promises"
import { join } from "node:path"

import { spawnBrokerChild } from "../../utils/brokerSpawn.js"

/**
 * The limits of one load: the address space and the wall time of the child.
 * Measured in the codesearch image (2026-12-12) on the largest shard of
 * kubernetes (289 MB; `zoekt-index` keeps a shard near 100 MB of text): the
 * load and the query took 41 ms, with 50 MB resident and 2.53 GB of address
 * space (the mapped shard, the Go runtime and its threads), and 2.5 GiB was
 * the smallest limit that passed. 4 GiB also holds a shard at the 1 GiB limit
 * of the tarball.
 */
export const SHARD_LOAD_LIMITS = {
  addressSpaceKib: 4 * 1024 * 1024,
  timeMs: 30_000,
}

/**
 * True when each shard loads. `workDir` must not exist: this function makes
 * it, and removes it at the end. The child starts in it, with a link to the
 * shard under a plain name, so that its argv holds no data path and no id
 * (ADR-079, decision 7).
 */
export async function shardsLoad(
  shards: readonly string[],
  workDir: string,
  limits: typeof SHARD_LOAD_LIMITS = SHARD_LOAD_LIMITS,
): Promise<boolean> {
  await mkdir(workDir, { mode: 0o700 })
  try {
    for (const [index, shard] of shards.entries()) {
      const name = `${index}.zoekt`
      await symlink(shard, join(workDir, name))
      if (!(await shardLoads(name, workDir, limits))) return false
    }
    return true
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

function shardLoads(
  name: string,
  cwd: string,
  limits: typeof SHARD_LOAD_LIMITS,
): Promise<boolean> {
  const child = spawnBrokerChild(
    [
      "sh",
      "-c",
      // `ulimit -v` counts KiB. `exec` leaves one process to end.
      'ulimit -v "$0" && exec zoekt -shard "$1" "$2"',
      String(limits.addressSpaceKib),
      name,
      // One fixed query: the load reads the whole index, the query its
      // postings.
      "ctxpipe-shard-load-test",
    ],
    { cwd, env: { PATH: process.env.PATH ?? "" }, stdio: "ignore" },
  )
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), limits.timeMs)
    child.on("error", () => {
      clearTimeout(timer)
      resolve(false)
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      resolve(code === 0 && signal === null)
    })
  })
}
