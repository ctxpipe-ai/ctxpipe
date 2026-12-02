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
    // A job with no PATH (a structural search) finds its tools on the PATH
    // of the image; here, on the PATH of the test.
    env: { PATH: process.env.PATH, ...job.env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const tailBytes = job.outputTailBytes ?? 64 * 1024
  // The output of a test job is small: read it whole, keep the tail.
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ])
  const result = {
    exitCode,
    stdout: stdout.slice(-tailBytes),
    stderr: stderr.slice(-tailBytes),
    overMemoryLimit: false,
    peakRssMb: 0,
  }
  await job.collect?.(result)
  return result
}
