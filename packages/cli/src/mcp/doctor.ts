import { type CheckResult, runTargetChecks } from "../checks/target.js"

type McpDoctorResult = {
  status: "ready-for-oauth" | "ready-for-api-key" | "failed"
  target: string
  checks: CheckResult[]
  nextSteps: string[]
}

type DiagnoseMcpEndpointOptions = {
  url: string
  timeoutMs?: number
  /** Raw key from the doctor process env. Never written to the result. */
  apiKey?: string
}

/**
 * Runs the target checks of `ctxpipe/checks` against the origin of an MCP
 * URL. It throws before the first request when the URL is not a ctxpipe MCP
 * URL, or when it is plain HTTP on a host that is not loopback.
 */
export async function diagnoseMcpEndpoint(
  options: DiagnoseMcpEndpointOptions,
): Promise<McpDoctorResult> {
  let url: URL
  try {
    url = new URL(options.url)
  } catch {
    throw new Error("--url is not a valid URL")
  }
  if (url.pathname !== "/mcp")
    throw new Error(
      '--url must be the ctxpipe MCP URL, with the path "/mcp", for example https://app.example.com/mcp',
    )
  const checks = await runTargetChecks({
    baseUrl: url.origin,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
  })
  const read = checks.find((check) => check.id === "target.mcp_read")
  const status = checks.some((check) => check.status === "fail")
    ? "failed"
    : read?.status === "pass"
      ? "ready-for-api-key"
      : "ready-for-oauth"
  return {
    status,
    target: `${url.origin}/mcp`,
    checks,
    nextSteps:
      status === "failed"
        ? ["Fix each failed check, then run this command again."]
        : status === "ready-for-api-key"
          ? [
              "The MCP read with CTXPIPE_API_KEY passed: tools/list and list_workspaces answered.",
            ]
          : [
              "Complete OAuth in an MCP client to prove authenticated access.",
              "Set CTXPIPE_API_KEY to an API key of a test organization to add the MCP read.",
            ],
  }
}

export function formatMcpDoctorResult(result: McpDoctorResult): string {
  const lines = [`ctxpipe MCP doctor`, `Target: ${result.target}`, ""]
  for (const check of result.checks) {
    lines.push(
      `${check.status.toUpperCase().padEnd(4)} ${check.id}: ${check.detail}`,
    )
    if (check.fix?.say) lines.push(`     Fix: ${check.fix.say}`)
  }
  lines.push("", `Result: ${result.status}`)
  for (const step of result.nextSteps) lines.push(`Next: ${step}`)
  return lines.join("\n")
}
