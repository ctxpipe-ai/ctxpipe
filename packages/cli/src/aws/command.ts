// The `ctxpipe aws` command group. Keep this file free of AWS SDK imports:
// each subcommand loads its module (and the SDK clients) only when it runs.

import { type Command, CommanderError } from "commander"

import { errorResult, printResult, UsageError } from "./result.js"

/** Thrown after a commander usage error or a help text of an `aws` command; the result is already printed. */
export class HandledExit extends Error {}

export function addAwsCommands(program: Command, argv: string[]): Command {
  const json = argv.includes("--json")
  return program
    .command("aws")
    .description(
      "Deploy ctxpipe to your AWS account with an agent: init, doctor, deploy, verify. Flags only, no prompts; --json prints one result object.",
    )
    .exitOverride((err: CommanderError) => {
      if (err.exitCode === 0) {
        process.exitCode = 0
        throw new HandledExit(err.message)
      }
      // A commander usage error (unknown option, bad choice, no subcommand)
      // is exit code 3, as a missing required flag is.
      const command = argv[1] && !argv[1].startsWith("-") ? argv[1] : "aws"
      if (json)
        printResult(errorResult(command, new UsageError(err.message)), true)
      process.exitCode = 3
      throw new HandledExit(err.message)
    })
}
