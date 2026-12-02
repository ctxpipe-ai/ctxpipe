import { readFile } from "node:fs/promises"

/**
 * Read the resident memory of `pid` from `/proc` (Linux) every 200 ms, and
 * call `onOver` once when it is above `limitMb`. When `/proc` cannot be read
 * (macOS, or the process ended), nothing happens. Call the returned function
 * to stop.
 */
export function watchProcessRss(
  pid: number,
  limitMb: number,
  onOver: () => void,
): () => void {
  let over = false
  const timer = setInterval(() => {
    void readFile(`/proc/${pid}/status`, "utf8").then(
      (status) => {
        const kb = /^VmRSS:\s+(\d+) kB/m.exec(status)?.[1]
        if (over || kb === undefined || Number(kb) / 1024 <= limitMb) return
        over = true
        onOver()
      },
      () => {},
    )
  }, 200)
  return () => clearInterval(timer)
}
