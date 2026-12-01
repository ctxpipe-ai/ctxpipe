/**
 * The start self-test of the checkout sandbox (ADR-079, decision 8). When it
 * fails, codesearch does not start: there is no reduced mode.
 *
 * 1. `checkout-sandbox self-test`: the traps of the platform probes, as jobs
 *    in the sandbox.
 * 2. No file of the image has an owner or a group in the job range. Landlock
 *    does not control `chmod`, so a job could change the mode of such a file.
 */
import {
  CHECKOUT_SANDBOX_BINARY,
  runCommand as run,
} from "./checkoutSandbox.js"
import { JOB_UID_PARTS } from "./jobUidPool.js"

export class SandboxSelfTestError extends Error {
  constructor(reason: string) {
    super(`checkout sandbox unavailable: ${reason}`)
  }
}

/**
 * The files below `root`, on its file system only, whose owner or group is a
 * job id (100000 to 999999). `/tmp` is left out: no job may write it, and the
 * self-test of the wrapper makes its own files there.
 */
export async function filesOwnedByJobIds(
  root: string,
  limit = 10,
): Promise<string[]> {
  const { code, stdout, stderr } = await run("/usr/bin/find", [
    root,
    "-xdev",
    "(",
    "-path",
    "/tmp",
    "-prune",
    ")",
    "-o",
    "(",
    "-uid",
    "+99999",
    "-uid",
    "-1000000",
    ")",
    "-print",
    "-o",
    "(",
    "-gid",
    "+99999",
    "-gid",
    "-1000000",
    ")",
    "-print",
  ])
  // Without DAC_OVERRIDE, root cannot list some folders of other users.
  // find has tested the folder itself, so only another error fails the scan.
  const errors = stderr
    .split("\n")
    .filter((line) => line && !line.endsWith(": Permission denied"))
  if (code !== 0 && (code !== 1 || errors.length > 0))
    throw new SandboxSelfTestError(
      `the owner scan of ${root} failed (exit ${code}): ${stderr.trim()}`,
    )
  return stdout.split("\n").filter(Boolean).slice(0, limit)
}

/** Throws `SandboxSelfTestError` when the sandbox cannot run jobs safely. */
export async function runSandboxStartSelfTest(
  binary = CHECKOUT_SANDBOX_BINARY,
  imageRoot = "/",
): Promise<string> {
  const test = await run(binary, [
    "self-test",
    "--uid",
    String(JOB_UID_PARTS.scip.first),
  ]).catch((error: Error) => ({
    code: null,
    stdout: "",
    stderr: error.message,
  }))
  if (test.code !== 0)
    throw new SandboxSelfTestError(
      test.stderr.trim().replace(/^checkout sandbox unavailable: /, "") ||
        `the self-test exited with ${test.code}`,
    )
  const owned = await filesOwnedByJobIds(imageRoot)
  if (owned.length > 0)
    throw new SandboxSelfTestError(
      `files of the image have an owner or a group in the job range (100000 to 999999): ${owned.join(", ")}`,
    )
  return test.stdout.trim()
}
