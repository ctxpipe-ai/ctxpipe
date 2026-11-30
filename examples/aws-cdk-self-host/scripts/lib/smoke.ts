import { runTargetChecks } from "ctxpipe/checks"

/*
 * The smoke test of a deployed stack. It waits until `/.status` answers,
 * then runs the target checks of `ctxpipe/checks` (the status, the UI, the
 * OAuth metadata, the authorization server, the MCP challenge, the OpenAPI
 * spec and, with an API key, an MCP read): the same checks as `ctxpipe
 * doctor mcp` and the backend script `validateTarget.ts`.
 */

type SmokeOptions = {
  /** The origin of the stack, for example `https://app.example.com`. */
  baseUrl: string
  /** A personal API key of a test organization. Without it, no MCP read. */
  apiKey?: string
  /** The longest wait until `/.status` answers. */
  timeoutMs: number
  /** The wait between two status requests. */
  pollMs: number
  log: (message: string) => void
}

async function statusOk(origin: string): Promise<string> {
  try {
    const response = await fetch(`${origin}/.status`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status !== 200) return `HTTP ${response.status}`
    const body = (await response.json()) as { status?: unknown }
    return body.status === "ok" ? "ok" : `status ${String(body.status)}`
  } catch (error) {
    // Before the DNS record and the ALB are ready, the request fails.
    return error instanceof Error ? error.message : String(error)
  }
}

/** Waits until `/.status` of the origin answers ok; throws at the timeout. */
export async function waitForStatus(
  options: Pick<SmokeOptions, "baseUrl" | "timeoutMs" | "pollMs" | "log">,
): Promise<void> {
  const origin = new URL(options.baseUrl).origin
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    const state = await statusOk(origin)
    if (state === "ok") return
    if (Date.now() > deadline)
      throw new Error(
        `GET ${origin}/.status did not answer ok in ${Math.round(options.timeoutMs / 1000)} s: ${state}`,
      )
    options.log(`Waiting for ${origin}/.status… ${state}`)
    await new Promise((resolve) => setTimeout(resolve, options.pollMs))
  }
}

/** Returns true when no check fails. */
export async function runSmoke(options: SmokeOptions): Promise<boolean> {
  await waitForStatus(options)
  const results = await runTargetChecks({
    baseUrl: options.baseUrl,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
  })
  for (const result of results)
    options.log(`${result.status.toUpperCase()} ${result.id}: ${result.detail}`)
  return results.every((result) => result.status !== "fail")
}
