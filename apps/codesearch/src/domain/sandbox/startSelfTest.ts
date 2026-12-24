/**
 * The start self-test of the checkout sandbox (ADR-079, decision 8). When it
 * fails, codesearch does not start: there is no reduced mode.
 *
 * 1. `checkout-sandbox self-test`: the traps of the platform probes, as jobs
 *    in the sandbox.
 * 2. No file of the image has an owner or a group in the job range. Landlock
 *    does not control `chmod`, so a job could change the mode of such a file.
 *
 * A job makes no socket, and only a stream pair of its own (the seccomp
 * filter), so it reaches no unix socket of another process.
 */

import { lstat } from "node:fs/promises"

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
  // Other processes of the container remove their files during the scan,
  // and a removed file has no owner. Without DAC_OVERRIDE, root cannot list
  // some folders of other users. find has tested the folder itself, and a
  // job is in its other class: the scan can skip it only when its mode lets
  // no job search it (no search right for group or other).
  const errors: string[] = []
  for (const line of stderr.split("\n")) {
    if (!line || line.endsWith(": No such file or directory")) continue
    const denied = /^\S*find: '(.*)': Permission denied$/.exec(line)?.[1]
    if (denied === undefined) errors.push(line)
    else if (((await lstat(denied)).mode & 0o011) !== 0)
      throw new SandboxSelfTestError(
        `the owner scan cannot list ${denied}, and a job can pass through it`,
      )
  }
  if (code !== 0 && (code !== 1 || errors.length > 0))
    throw new SandboxSelfTestError(
      `the owner scan of ${root} failed (exit ${code}): ${stderr.trim()}`,
    )
  // The error names the first ten.
  return stdout.split("\n").filter(Boolean).slice(0, 10)
}

/** Throws `SandboxSelfTestError` when the sandbox cannot run jobs safely. */
export async function runSandboxStartSelfTest({
  binary = CHECKOUT_SANDBOX_BINARY,
  imageRoot = "/",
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
  const owned = await filesOwnedByJobIds(imageRoot)
  if (owned.length > 0)
    throw new SandboxSelfTestError(
      `files of the image have an owner or a group in the job range (${JOB_IDS.first} to ${JOB_IDS.last}): ${owned.join(", ")}`,
    )
  return test.stdout.trim()
}
