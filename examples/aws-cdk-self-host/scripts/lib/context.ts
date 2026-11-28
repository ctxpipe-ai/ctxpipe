import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The CDK context of the example app for the scripts (smoke, teardown, e2e).
 * The order is the order of the CDK CLI: a `-c key=value` argument, then an
 * environment variable, then `cdk.json`.
 */
type AppContext = {
  stackName: string
  domainName: string | undefined
}

/** The `-c key=value` (or `--context key=value`) pairs of `argv`. */
function contextArgs(argv: string[]): Record<string, string> {
  const pairs: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ""
    let value: string | undefined
    if (arg === "-c" || arg === "--context") value = argv[++i]
    else if (arg.startsWith("-c") && arg.includes("=")) value = arg.slice(2)
    else if (arg.startsWith("--context=")) value = arg.slice(10)
    const eq = value?.indexOf("=") ?? -1
    if (value && eq > 0) pairs[value.slice(0, eq)] = value.slice(eq + 1)
  }
  return pairs
}

export function readContext(argv: string[]): AppContext {
  const args = contextArgs(argv)
  let file: Record<string, unknown> = {}
  try {
    file =
      (
        JSON.parse(
          readFileSync(join(__dirname, "..", "..", "cdk.json"), "utf8"),
        ) as { context?: Record<string, unknown> }
      ).context ?? {}
  } catch {
    // No cdk.json: the defaults apply.
  }
  const fromFile = (key: string) =>
    typeof file[key] === "string" ? (file[key] as string) : undefined
  return {
    stackName:
      args.stackName ||
      process.env.CDK_STACK_NAME?.trim() ||
      fromFile("stackName") ||
      "CtxpipeSelfHostE2E",
    domainName:
      args.domainName ||
      process.env.DOMAIN_NAME?.trim() ||
      fromFile("domainName") ||
      undefined,
  }
}
