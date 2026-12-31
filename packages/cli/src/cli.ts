import type { Keychain } from "./mcp/login.js"
import { runProgram } from "./program.js"

export async function runCli(
  rawArgs: string[] = process.argv.slice(2),
  keychain?: Keychain,
): Promise<void> {
  await runProgram(rawArgs, keychain)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`ctxpipe: ${message}`)
    process.exitCode = 1
  })
}
