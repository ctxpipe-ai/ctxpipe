#!/usr/bin/env npx tsx
/**
 * Smoke-test a deployed stack: wait for `/.status`, then run the backend's
 * `validateTarget` checks. Exit 1 when a check fails.
 *
 * Usage:
 *   pnpm --filter @ctxpipe/aws-cdk-self-host smoke [https://<origin>]
 *   pnpm --filter @ctxpipe/aws-cdk-self-host smoke -- -c domainName=app.example.com
 *
 * Without an origin, the script uses `https://<domainName>` from the CDK
 * context. Set VALIDATE_API_KEY to a personal API key of a test
 * organization to include the MCP read. `--timeout-minutes <n>` sets the
 * longest wait for `/.status` (default 20).
 */
import { readContext } from "./lib/context"
import { runSmoke } from "./lib/smoke"

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--")
  const timeoutIndex = args.indexOf("--timeout-minutes")
  const minutes = timeoutIndex >= 0 ? Number(args[timeoutIndex + 1]) : 20
  const positional = args.filter(
    (arg, i) =>
      !arg.startsWith("-") &&
      !["-c", "--context", "--timeout-minutes"].includes(args[i - 1] ?? ""),
  )
  const { domainName } = readContext(args)
  const baseUrl = positional[0] ?? (domainName && `https://${domainName}`)
  if (!baseUrl)
    throw new Error("Give the origin of the stack, or -c domainName=<domain>.")
  const ok = await runSmoke({
    baseUrl,
    apiKey: process.env.VALIDATE_API_KEY?.trim() || undefined,
    timeoutMs: minutes * 60_000,
    pollMs: 15_000,
    log: (line) => console.log(line),
  })
  console.log(ok ? "Smoke passed." : "Smoke failed.")
  if (!ok) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
