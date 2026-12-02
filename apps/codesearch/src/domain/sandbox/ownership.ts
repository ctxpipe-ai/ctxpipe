/**
 * The ownership walks of the checkout sandbox (ADR-079, decision 2).
 *
 * Before a job, the broker gives the paths that the job writes to the job
 * uid. After the job, it gives them back to root, and only then does the uid
 * go back to the pool. The walks use `lchown` and never follow a symlink.
 * From the go-live (CTX-1898), the container has no `DAC_OVERRIDE` or
 * `DAC_READ_SEARCH`, so root reads a folder of another owner only through
 * its permission bits. Before a walk
 * descends into a folder that root cannot read, it makes root the owner
 * (`CHOWN`) and gives root full access (`FOWNER`). Thus a job cannot block
 * the walk back with a folder of mode 000.
 */
import { chmod, lchown, lstat, readdir } from "node:fs/promises"
import { join } from "node:path"

/** The job uids and gids of the wrapper (`grants.rs`). */
export const JOB_IDS = { first: 100_000, last: 999_999 }

function isJobId(id: number): boolean {
  return id >= JOB_IDS.first && id <= JOB_IDS.last
}

type Stats = Awaited<ReturnType<typeof lstat>>

/**
 * Visits each entry below `root` and `root` itself, children first, with no
 * symlink followed. When root cannot list a folder that `mayTake` accepts,
 * the walk makes root its owner with full access first; another such folder
 * is not entered. A missing `root` is no error.
 */
async function walk(
  root: string,
  visit: (path: string, stats: Stats) => Promise<void>,
  mayTake: (stats: Stats) => boolean = () => true,
): Promise<void> {
  const stats = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!stats) return
  if (stats.isDirectory()) {
    const names = await readdir(root).catch(
      async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EACCES") throw error
        if (!mayTake(stats)) return []
        await lchown(root, 0, 0)
        await chmod(root, (Number(stats.mode) & 0o7777) | 0o700)
        return readdir(root)
      },
    )
    for (const name of names) await walk(join(root, name), visit, mayTake)
  }
  await visit(root, stats)
}

/** Gives each entry below each path to the job uid (also its gid). */
export async function giveToJob(paths: string[], uid: number): Promise<void> {
  for (const path of paths)
    await walk(path, async (entry) => lchown(entry, uid, uid))
}

/** Gives each entry below each path back to root. */
export async function giveBackToRoot(paths: string[]): Promise<void> {
  for (const path of paths)
    await walk(path, async (entry) => lchown(entry, 0, 0))
}

/**
 * The recovery after a crash: gives each entry below `root` whose owner or
 * group is a job id back to root. Each other entry keeps its owner.
 */
export async function recoverJobFiles(root: string): Promise<number> {
  const ofJob = (stats: Stats) =>
    isJobId(Number(stats.uid)) || isJobId(Number(stats.gid))
  let recovered = 0
  await walk(
    root,
    async (entry, stats) => {
      if (!ofJob(stats)) return
      await lchown(entry, 0, 0)
      recovered += 1
    },
    // A folder of another owner keeps its owner.
    ofJob,
  )
  return recovered
}
