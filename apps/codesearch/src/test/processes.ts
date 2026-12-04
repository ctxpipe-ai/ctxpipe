import { readdir, readFile } from "node:fs/promises"

/**
 * The live processes (not zombies) whose real, effective or saved uid is
 * `uid`: the processes of a job uid that the reaper must end.
 */
export async function processesOf(uid: number): Promise<number[]> {
  const pids: number[] = []
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const status = await readFile(`/proc/${entry}/status`, "utf8").catch(
      () => "",
    )
    const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status)
    const zombie = /^State:\s+[ZX]/m.test(status)
    if (!zombie && uids && uids.slice(1, 4).includes(String(uid)))
      pids.push(Number(entry))
  }
  return pids
}
