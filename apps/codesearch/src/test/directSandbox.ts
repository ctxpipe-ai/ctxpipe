import { readStreamTail } from "../domain/indexing/streamTail.js"
import type {
  SandboxJob,
  SandboxResult,
} from "../domain/sandbox/checkoutSandbox.js"

/**
 * A stand-in for `runInCheckoutSandbox` in tests that do not run as root in
 * the codesearch image: the default sandbox takes the volume lock of the
 * data volume, and it gives the written paths to a job uid. This runs the
 * argv of the job directly with `Bun.spawn` (a test can stub it), in the cwd
 * and with the env of the job. It has no grants and no memory limit. The
 * traps of `checkoutSandbox.traps.test.ts` and the real indexer runs prove
 * the sandbox itself.
 */
export async function runDirect(job: SandboxJob): Promise<SandboxResult> {
  const subprocess = Bun.spawn(job.argv, {
    cwd: job.cwd,
    env: job.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const tailBytes = job.outputTailBytes ?? 64 * 1024
  const [stdout, stderr, exitCode] = await Promise.all([
    readStreamTail(subprocess.stdout, tailBytes),
    readStreamTail(subprocess.stderr, tailBytes),
    subprocess.exited,
  ])
  return {
    exitCode,
    stdout,
    stderr,
    timedOut: false,
    overMemoryLimit: false,
    peakRssMb: 0,
  }
}
