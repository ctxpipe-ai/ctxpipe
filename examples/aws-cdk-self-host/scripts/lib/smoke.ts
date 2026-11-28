import { spawn } from "node:child_process"
import { join } from "node:path"

/*
 * The smoke test of a deployed stack. It waits until `/.status` answers,
 * then runs the backend's own `validateTarget` checks (the status, the UI,
 * the OAuth metadata, the MCP challenge, the OpenAPI spec and, with an API
 * key, an MCP read). The checks run in the backend's CLI under Bun, so this
 * example does not compile the backend source.
 */

const validateTargetCli = join(
  __dirname,
  "../../../../apps/backend/src/scripts/validateTarget.ts",
)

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

type CheckResult = { name: string; ok: boolean; detail: string }

const isCheckResult = (value: unknown): value is CheckResult =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as CheckResult).name === "string" &&
  typeof (value as CheckResult).ok === "boolean" &&
  typeof (value as CheckResult).detail === "string"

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

/** Returns true when each check passes. */
export async function runSmoke(options: SmokeOptions): Promise<boolean> {
  const origin = new URL(options.baseUrl).origin
  await waitForStatus(options)

  const env = { ...process.env }
  delete env.VALIDATE_API_KEY
  if (options.apiKey) env.VALIDATE_API_KEY = options.apiKey
  else options.log("No API key: the MCP read is skipped.")
  const args = [
    "--no-env-file",
    "run",
    validateTargetCli,
    origin,
    ...(options.apiKey ? [] : ["--no-mcp-read"]),
  ]
  const { code, stdout } = await new Promise<{ code: number; stdout: string }>(
    (resolve, reject) => {
      const child = spawn("bun", args, {
        env,
        stdio: ["ignore", "pipe", "inherit"],
      })
      let stdout = ""
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
      child.on("error", reject)
      child.on("close", (exitCode) => resolve({ code: exitCode ?? 1, stdout }))
    },
  )
  let results: CheckResult[] = []
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (Array.isArray(parsed) && parsed.every(isCheckResult)) results = parsed
    else
      options.log(`validateTarget gave output of an unknown shape: ${stdout}`)
  } catch {
    options.log(stdout)
  }
  for (const result of results)
    options.log(
      `${result.ok ? "PASS" : "FAIL"} ${result.name}: ${result.detail}`,
    )
  return (
    code === 0 && results.length > 0 && results.every((result) => result.ok)
  )
}
