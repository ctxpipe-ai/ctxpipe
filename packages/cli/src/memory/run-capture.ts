import {
  extractWorkspaceCwd,
  markDismissed,
  markPromoted,
  observeCapture,
  parseHost,
  readStdinJson,
  resolveRepoRoot,
  digestCapture,
  type CaptureHost,
} from "./capture.js"
import { resolveCaptureHost } from "./harness.js"
import { isJudgeHost, recordReply, runJudge, startJudge } from "./judge.js"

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
  // Gemini CLI and Antigravity parse the stdout of each hook as JSON, so
  // their hooks answer with an object, also when capture fails.
  const answersJson = opts.host === "gemini" || opts.host === "antigravity"
  try {
    const payload = await readStdinJson()
    if (/^sessionStart$/i.test(opts.event)) {
      // The session-start hook of an older init: it adds nothing to the
      // session (ADR-024, CTX-2224).
      if (answersJson) await writeStdoutJson({})
      return
    }
    const host = hostFor(opts.host, payload)
    if (opts.event === "Stop") {
      // The reply hook only records the agent's last reply for the capture
      // event of the next prompt. Its output ends the turn (ADR-024).
      const sessionId = payload.session_id
      if (host && isJudgeHost(host) && typeof sessionId === "string")
        recordReply(
          {
            sessionId,
            cwd: resolveRepoRoot(extractWorkspaceCwd(payload)),
          },
          payload.last_assistant_message,
        )
      await writeStdoutJson({})
      return
    }
    if (!host) return
    const result = observeCapture({
      host,
      eventType: opts.event || "unknown",
      payload,
      hookHost: parseHost(opts.host),
    })
    const judge = result.judge ? startJudge(result.judge) : false
    if (answersJson) await writeStdoutJson({})
    if (process.env.CTXPIPE_MEMORY_CAPTURE_DEBUG === "1") {
      // No prompt text: the debug line says only what capture did.
      process.stderr.write(
        `${JSON.stringify({ wrote: result.wrote, judge })}\n`,
      )
    }
  } catch {
    // fail-open: never break the host agent session
    if (answersJson) await writeStdoutJson({}).catch(() => undefined)
  }
  process.exitCode = 0
}

/**
 * The detached judge of one session, which the prompt hook starts. It never
 * writes to stdout and never fails: a failure goes to the inbox (ADR-024).
 */
export async function runMemoryCaptureJudge(opts: {
  host: string
  session: string
}): Promise<void> {
  try {
    if (!isJudgeHost(opts.host)) return
    await runJudge({
      host: opts.host,
      sessionId: opts.session,
      cwd: process.cwd(),
    })
  } catch {
    // fail-open: runJudge records its own failures
  }
  process.exitCode = 0
}

/**
 * Print the digest of the open candidates (`digest` and `summary`), for a
 * review that a person asks for or that a scheduled job runs (ADR-024).
 */
export async function runMemoryCaptureDigest(): Promise<void> {
  process.stdout.write(`${digestCapture().message}\n`)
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
