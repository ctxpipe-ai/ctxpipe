import { execFileSync } from "node:child_process"

import { vi } from "vitest"

import { scrubForModel } from "../src/retrieval/services/scrubForModel.js"

/**
 * Stop the secret scrubber of this test file, so that a new one cannot start
 * until `vi.unstubAllEnvs()`. Each test file has its own scrubber process.
 */
export async function breakScrubber(): Promise<void> {
  // The process starts with the first call.
  await scrubForModel("")
  vi.stubEnv("CTXPIPE_CONVERT", "/nonexistent/ctxpipe-convert")
  const pid = execFileSync("pgrep", [
    "-P",
    String(process.pid),
    "-f",
    "--",
    "--scrub",
  ])
  process.kill(Number(pid.toString().trim()), "SIGKILL")
}
