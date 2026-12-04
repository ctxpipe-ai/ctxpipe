/**
 * The start self-test of the checkout sandbox (ADR-079, decision 8). When it
 * fails, codesearch does not start: there is no reduced mode.
 *
 * 1. `checkout-sandbox self-test`: the traps of the platform probes, as jobs
 *    in the sandbox.
 * 2. No file of the image has an owner or a group in the job range. Landlock
 *    does not control `chmod`, so a job could change the mode of such a file.
 * 3. No abstract unix socket is bound in the network namespace of the
 *    container. Landlock below ABI 6 does not control a connect to one, so a
 *    job could reach a service that listens there.
 */
import { readFile } from "node:fs/promises"

import { DATA_VOLUME_DIR } from "../../config/paths.js"
import { JOB_IDS, JOB_UID_PARTS } from "./jobUidPool.js"
import { CHECKOUT_SANDBOX_BINARY, runToEnd } from "./ownership.js"

export class SandboxSelfTestError extends Error {
  constructor(reason: string) {
    super(`checkout sandbox unavailable: ${reason}`)
  }
}

/**
 * The files below `root`, on its file system only, whose owner or group is a
 * job id (`JOB_IDS`). `/tmp` is left out: no job may write it, and the
 * self-test of the wrapper makes its own files there. The data folder is
 * left out too: a file of a job uid there is one that a crash left, and the
 * recovery gives it back to root.
 */
export async function filesOwnedByJobIds(root: string): Promise<string[]> {
  const above = `+${JOB_IDS.first - 1}`
  const below = `-${JOB_IDS.last + 1}`
  const { code, stdout, stderr } = await runToEnd("/usr/bin/find", [
    root,
    "-xdev",
    "(",
    "-path",
    "/tmp",
    "-o",
    "-path",
    DATA_VOLUME_DIR,
    ")",
    "-prune",
    "-o",
    "(",
    "-uid",
    above,
    "-uid",
    below,
    ")",
    "-print",
    "-o",
    "(",
    "-gid",
    above,
    "-gid",
    below,
    ")",
    "-print",
  ])
  // Without DAC_OVERRIDE, root cannot list some folders of other users.
  // find has tested the folder itself. Other processes of the container
  // remove their files during the scan, and a removed file has no owner. So
  // only another error fails the scan.
  const errors = stderr
    .split("\n")
    .filter(
      (line) =>
        line &&
        !line.endsWith(": Permission denied") &&
        !line.endsWith(": No such file or directory"),
    )
  if (code !== 0 && (code !== 1 || errors.length > 0))
    throw new SandboxSelfTestError(
      `the owner scan of ${root} failed (exit ${code}): ${stderr.trim()}`,
    )
  // The error names the first ten.
  return stdout.split("\n").filter(Boolean).slice(0, 10)
}

/** The abstract unix sockets in a `/proc/net/unix` table (a path with `@`). */
export async function abstractUnixSockets(
  table = "/proc/net/unix",
): Promise<string[]> {
  return (await readFile(table, "utf8"))
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/)[7])
    .filter((path): path is string => path?.startsWith("@") === true)
}

/** Throws `SandboxSelfTestError` when the sandbox cannot run jobs safely. */
export async function runSandboxStartSelfTest({
  binary = CHECKOUT_SANDBOX_BINARY,
  imageRoot = "/",
  unixTable = "/proc/net/unix",
} = {}): Promise<string> {
  const test = await runToEnd(binary, [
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
  const sockets = await abstractUnixSockets(unixTable)
  if (sockets.length > 0)
    throw new SandboxSelfTestError(
      `the container has an abstract unix socket that a job could connect to: ${sockets.join(", ")}`,
    )
  const owned = await filesOwnedByJobIds(imageRoot)
  if (owned.length > 0)
    throw new SandboxSelfTestError(
      `files of the image have an owner or a group in the job range (${JOB_IDS.first} to ${JOB_IDS.last}): ${owned.join(", ")}`,
    )
  return test.stdout.trim()
}
