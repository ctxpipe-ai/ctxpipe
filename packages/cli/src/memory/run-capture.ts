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

/** Read stdin JSON only when piped; interactive TTY must not hang waiting for EOF. */
async function readOptionalStdinJson(): Promise<Record<string, unknown>> {
  if (process.stdin.isTTY) return {}
  try {
    return await readStdinJson()
  } catch {
    return {}
  }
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
 * Stop handler: observe the payload, then print `{}` so that the turn ends.
 * It never continues the turn (ADR-024); the inbox is reviewed on request.
 */
export async function runMemoryCaptureFinalize(opts: {
  host: string
  event: string
}): Promise<void> {
  // Hooks always pipe JSON; still tolerate empty/TTY for local debugging.
  const payload = await readOptionalStdinJson()
  try {
    const host = hostFor(opts.host, payload)
    if (host) {
      observeCapture({ host, eventType: opts.event || "Stop", payload })
    }
  } catch {
    // fail-open: never break the host agent session
  }
  try {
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
