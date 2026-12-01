// The `ctxpipe aws verify` subcommand. Keep this file free of AWS SDK
// imports: the checks load only when the command runs.

import type { Command } from "commander"

import { runAwsCommand } from "../result.js"
import type { VerifyFlags } from "./index.js"

export function addVerifyCommand(aws: Command): void {
  aws
    .command("verify")
    .description(
      "Prove that a deploy works: the stack, the ECS services, the hosts, the SES identity of the admin and the target checks. Ends with the next steps. Reads only.",
    )
    .option(
      "--dir <path>",
      "The app folder of `ctxpipe aws init` (default: . or ./ctxpipe-aws)",
    )
    .option(
      "--stack-name <name>",
      "The CloudFormation stack name (default: Ctxpipe)",
    )
    .option(
      "--region <region>",
      "The AWS region (default: of the profile, else us-east-1)",
    )
    .option("--profile <name>", "The AWS profile")
    .option(
      "--admin-email <address>",
      "The admin email address, when there is no app folder",
    )
    .option(
      "--api-key-env <name>",
      "The name of an environment variable that holds a ctxpipe API key; adds an MCP read",
    )
    .option("--json", "Print one JSON object on stdout")
    .action(async (options: VerifyFlags & { json?: boolean }) => {
      await runAwsCommand(
        "verify",
        { json: !!options.json },
        async (progress) => {
          const { runVerify } = await import("./index.js")
          return runVerify(options, progress)
        },
      )
    })
}
