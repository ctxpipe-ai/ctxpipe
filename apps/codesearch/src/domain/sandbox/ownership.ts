/**
 * The ownership walks of the checkout sandbox (ADR-079, decision 2), and the
 * removal of a tree that a job wrote.
 *
 * Before a job, the broker gives the paths that the job writes to the job
 * uid. After the job, it gives them back to root, and only then does the uid
 * go back to the pool. A job can make a tree deeper than `PATH_MAX`, where a
 * walk by full path fails. Thus the wrapper walks each tree by name from
 * folder to folder (`checkout-sandbox chown-tree`, `recover` and
 * `remove-tree`), and never follows a symlink. The paths go on stdin, not
 * into argv, because they hold tenant ids (decision 7).
 */
import { spawnBrokerChild } from "../../utils/brokerSpawn.js"

export const CHECKOUT_SANDBOX_BINARY = "/usr/local/bin/checkout-sandbox"

/**
 * Runs a command to its end, with no env and with `stdin` as its input, and
 * returns its output.
 */
export function runToEnd(
  binary: string,
  args: string[],
  stdin = "",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnBrokerChild([binary, ...args], {
      env: {},
      stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (data) => (stdout += data))
    child.stderr?.on("data", (data) => (stderr += data))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
    // A child that ends early closes stdin: its exit code tells why.
    child.stdin?.on("error", () => undefined)
    child.stdin?.end(stdin)
  })
}

/** Runs a tree command of the wrapper on `paths`, and returns its stdout. */
async function treeCommand(args: string[], paths: string[]): Promise<string> {
  const { code, stdout, stderr } = await runToEnd(
    CHECKOUT_SANDBOX_BINARY,
    args,
    paths.map((path) => `${path}\0`).join(""),
  )
  if (code === 0) return stdout
  throw new Error(
    stderr.trim() || `checkout-sandbox ${args[0]} exited with ${code}`,
  )
}

/** Gives each entry below each path to the job uid (also its gid). */
export async function giveToJob(paths: string[], uid: number): Promise<void> {
  await treeCommand(["chown-tree", String(uid)], paths)
}

/** Gives each entry below each path back to root. */
export async function giveBackToRoot(paths: string[]): Promise<void> {
  await treeCommand(["chown-tree", "0"], paths)
}

/**
 * The recovery after a crash: gives each entry below `root` whose owner or
 * group is a job id back to root, and returns their count. Each other entry
 * keeps its owner.
 */
export async function recoverJobFiles(root: string): Promise<number> {
  return Number(await treeCommand(["recover"], [root]))
}

/** Removes each tree. A missing path is no error. */
export async function removeJobTrees(paths: string[]): Promise<void> {
  await treeCommand(["remove-tree"], paths)
}
