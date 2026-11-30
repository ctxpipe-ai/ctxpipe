// The `ctxpipe aws` command group. Keep this file free of AWS SDK imports:
// each subcommand loads its module (and the SDK clients) only when it runs.

import { type Command, type CommanderError, Option } from "commander"

import { sizes } from "./app-config.js"
import { addDoctorCommand } from "./doctor/command.js"
import type { InitFlags } from "./init.js"
import {
  errorResult,
  printResult,
  runAwsCommand,
  UsageError,
} from "./result.js"
import { addVerifyCommand } from "./verify/command.js"

/** Thrown after a commander usage error or a help text of an `aws` command; the result is already printed. */
export class HandledExit extends Error {}

export function addAwsCommands(program: Command, argv: string[]): Command {
  const json = argv.includes("--json")
  const aws = program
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

  aws
    .command("init")
    .description(
      "Write the CDK app of ctxpipe in a new folder, then run npm install and cdk synth. Reads AWS only: the region of the profile and the Route 53 hosted zones.",
    )
    .option(
      "--domain <name>",
      "Domain name of ctxpipe (required), for example ctxpipe.example.com",
    )
    .option(
      "--admin-email <address>",
      "Email address of the first user, the admin (required)",
    )
    .option(
      "--region <region>",
      "AWS region (default: the region of the profile, else us-east-1)",
    )
    .option(
      "--profile <name>",
      "AWS profile (default: the default credentials)",
    )
    .addOption(
      new Option("--size <size>", "Capacity profile")
        .choices(sizes)
        .default("small"),
    )
    .option("--stack-name <name>", "CloudFormation stack name", "Ctxpipe")
    .option("--dir <path>", "Folder of the new CDK app", "ctxpipe-aws")
    .option("--json", "Print one JSON result object on stdout", false)
    .action(async (opts: InitFlags & { json: boolean }) => {
      const { initApp } = await import("./init.js")
      await runAwsCommand("init", { json: opts.json }, (progress) =>
        initApp(opts, progress),
      )
    })

  addDoctorCommand(aws)
  addVerifyCommand(aws)
  return aws
}
