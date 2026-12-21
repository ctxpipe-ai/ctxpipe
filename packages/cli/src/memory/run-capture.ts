import { captureRunner, storedCaptureScript } from "./capture-runner.js"
import {
  extractWorkspaceCwd,
  openCandidates,
  inAutomaticReview,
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
import {
  isJudgeHost,
  recordReply,
  runJudge,
  startJudge,
  startRoute,
} from "./judge.js"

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
    const host = hostFor(opts.host, payload)
    if (/^sessionStart$/i.test(opts.event)) {
      const line = host ? reviewLine(host, payload) : ""
      // Cursor reads `additional_context` of a JSON object, the Copilot CLI
      // `additionalContext` and VS Code its `hookSpecificOutput`, Devin
      // (through the Claude Code hook) and Gemini CLI a `hookSpecificOutput`,
      // Cline `contextModification`, Antigravity `injectSteps`; Claude Code and
      // Codex read plain text on stdout as context.
      if (!line) {
        if (answersJson) await writeStdoutJson({})
        return
      }
      if (host === "cursor") await writeStdoutJson({ additional_context: line })
      else if (host === "vscode" || host === "devin" || host === "gemini")
        await writeStdoutJson({
          ...(host === "vscode" ? { additionalContext: line } : {}),
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: line,
          },
        })
      else if (host === "cline")
        await writeStdoutJson({ contextModification: line })
      else if (host === "antigravity")
        await writeStdoutJson({
          injectSteps: [{ systemMessage: { systemMessage: line } }],
        })
      else process.stdout.write(`${line}\n`)
      return
    }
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
 * Print the digest of the open candidates (`digest` and `summary`). With a
 * host, only the candidates of that host and route: the review line names
 * them (ADR-024, item 11). With no host, each open candidate, for a review
 * that the person asks for.
 */
export async function runMemoryCaptureDigest(
  opts: { host?: string; route?: string } = {},
): Promise<void> {
  const host = parseHost(opts.host)
  if ((opts.host || opts.route) && !(isJudgeHost(host) && opts.route)) {
    process.stderr.write(
      "ctxpipe: --host and --route go together, as the review line of a Claude Code or Codex session names them\n",
    )
    process.exitCode = 1
    return
  }
  const digest = digestCapture(
    opts.route ? { session: { host, route: opts.route } } : {},
  )
  process.stdout.write(`${digest.message}\n`)
  process.exitCode = 0
}

/**
 * The review line of a session that starts (ADR-024, item 11). On the judge,
 * it counts the candidates of the session's host and route, and names the
 * digest of only those. A session with no route (no runner, or the cues)
 * gets the count of all open candidates, for a review that the person asks
 * for. It prints nothing else, and it never blocks the session. It counts no
 * personal candidate: no host shows that a person typed its quote, so no
 * review of an agent acts on it (ADR-024, CTX-2206).
 */
function reviewLine(
  host: CaptureHost,
  payload: Record<string, unknown>,
): string {
  const repoRoot = resolveRepoRoot(extractWorkspaceCwd(payload))
  const route = startRoute(host, payload, repoRoot)
  const open = openCandidates(repoRoot).candidates
  const count = route
    ? open.filter(inAutomaticReview({ host, route })).length
    : open.filter((c) => c.kind !== "personal").length
  if (count === 0) return ""
  const runner = captureRunner(storedCaptureScript(repoRoot))
  const wait =
    count === 1 ? "1 memory candidate waits" : `${count} memory candidates wait`
  return route
    ? `${wait}: run \`${runner} memory capture digest --host ${host} --route ${route}\``
    : `${wait}. Review them only when the person asks for it.`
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
