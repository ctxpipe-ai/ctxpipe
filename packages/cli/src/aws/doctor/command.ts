// The `ctxpipe aws doctor` subcommand. Keep this file free of AWS SDK
// imports: the checks load only when the command runs.

import type { Command } from "commander"

import { runAwsCommand } from "../result.js"
import type { DoctorFlags } from "./settings.js"

type DoctorOptions = DoctorFlags & { json?: boolean }

export function addDoctorCommand(aws: Command): void {
  aws
    .command("doctor")
    .description(
      "Find each blocker before a deploy, with its fix. Reads ctxpipe.aws.json of the app folder when it is there; changes nothing in the account.",
    )
    .option(
      "--dir <path>",
      "The app folder of `ctxpipe aws init` (default: . or ./ctxpipe-aws)",
    )
    .option("--domain <name>", "The domain name for ctxpipe, before init")
    .option("--admin-email <address>", "The admin email address, before init")
    .option(
      "--region <region>",
      "The AWS region (default: of the profile, else us-east-1)",
    )
    .option("--profile <name>", "The AWS profile")
    .option(
      "--stack-name <name>",
      "The CloudFormation stack name (default: Ctxpipe)",
    )
    .option(
      "--vpc-id <id>",
      "The VPC of the user, before init (default: a new VPC)",
    )
    .option("--json", "Print one JSON object on stdout")
    .action(async (options: DoctorOptions) => {
      await runAwsCommand(
        "doctor",
        { json: !!options.json },
        async (progress) => {
          const { runDoctor } = await import("./index.js")
          return runDoctor(options, progress)
        },
      )
    })
}
