import {
  extractWorkspaceCwd,
  markDismissed,
  markPromoted,
  observeCapture,
  parseHost,
  readStdinJson,
  resolveRepoRoot,
  summarizeCapture,
  type CaptureHost,
} from "./capture.js"
import { resolveCaptureHost } from "./harness.js"

function hostFor(
  flag: string,
  payload: Record<string, unknown>,
): CaptureHost | null {
  return resolveCaptureHost(
    parseHost(flag),
    payload,
    resolveRepoRoot(extractWorkspaceCwd(payload)),
  )
}

function writeStdoutJson(payload: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = process.stdout.write(`${JSON.stringify(payload)}\n`, (err) => {
      if (err) reject(err)
      else resolve()
    })
    if (!ok) {
      process.stdout.once("error", reject)
    }
  })
}

export async function runMemoryCaptureObserve(opts: {
  host: string
  event: string
}): Promise<void> {
  try {
    const payload = await readStdinJson()
    const host = hostFor(opts.host, payload)
    if (!host) return
    const result = observeCapture({
      host,
      eventType: opts.event || "unknown",
      payload,
    })
    if (process.env.CTXPIPE_MEMORY_CAPTURE_DEBUG === "1") {
      process.stderr.write(`${JSON.stringify(result)}\n`)
    }
  } catch {
    // fail-open: never break the host agent session
  }
  process.exitCode = 0
}

/** Print the open candidates for a review on request. */
export async function runMemoryCaptureSummary(): Promise<void> {
  process.stdout.write(`${summarizeCapture().message}\n`)
  process.exitCode = 0
}

/**
 * Retired Stop hook. It prints `{}` so that the turn ends. Hooks of an older
 * `memory init` still call it until `memory init` runs again (ADR-024).
 */
export async function runMemoryCaptureFinalize(): Promise<void> {
  try {
    // Read the Stop payload, so that the host's write to the pipe does not fail.
    if (!process.stdin.isTTY) await readStdinJson().catch(() => undefined)
    await writeStdoutJson({})
  } catch {
    // fail-open
  }
  process.exitCode = 0
}

export async function runMemoryCapturePromote(ids: string[]): Promise<void> {
  try {
    markPromoted(ids)
    await writeStdoutJson({ ok: true, promoted: ids })
  } catch {
    process.exitCode = 1
    return
  }
  process.exitCode = 0
}

export async function runMemoryCaptureDismiss(ids: string[]): Promise<void> {
  try {
    markDismissed(ids)
    await writeStdoutJson({ ok: true, dismissed: ids })
  } catch {
    process.exitCode = 1
    return
  }
  process.exitCode = 0
}
