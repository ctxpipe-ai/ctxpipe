// The `ctxpipe aws` command group. Keep this file free of AWS SDK imports:
// each subcommand loads its module (and the SDK clients) only when it runs.

import { type Command, type CommanderError, Option } from "commander"

import { decisionProviders, sizes } from "./app-config.js"
import type { DeployFlags } from "./deploy.js"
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
      "Write the CDK app of ctxpipe in a new folder, then run npm install and cdk synth. Reads AWS only: the region of the profile, the Route 53 hosted zones, the ACM certificates and the VPC of --vpc-id.",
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
    .option(
      "--vpc-id <id>",
      "A VPC that you have, with public and private subnets (default: a new VPC)",
    )
    .option(
      "--private-subnet-ids <list>",
      "With --vpc-id: the private subnets that only ctxpipe uses, separated by commas, in two Availability Zones or more (required with --vpc-id)",
    )
    .option(
      "--certificate-arn <arn>",
      "An ACM certificate of the domain (default: with external DNS, an issued certificate that covers the domain)",
    )
    .option(
      "--allowed-cidrs <list>",
      "IPv4 CIDRs that the load balancer admits, separated by commas (default: all)",
    )
    .addOption(
      new Option(
        "--decision-provider <provider>",
        "Provider of the decision model of the knowledge plane (required; no default)",
      ).choices(decisionProviders),
    )
    .option(
      "--decision-model <id>",
      "Decision model ID (default: the default model of the provider)",
    )
    .option(
      "--decision-base-url <url>",
      "Base URL of the decision model, for example of an OpenAI-compatible server",
    )
    .option(
      "--decision-key-secret <name-or-arn>",
      "An existing Secrets Manager secret with the decision-model key (default: a secret of the provider and endpoint, which deploy makes from DECISION_MODEL_API_KEY)",
    )
    .option("--json", "Print one JSON result object on stdout", false)
    .action(async (opts: InitFlags & { json: boolean }) => {
      const { initApp } = await import("./init.js")
      await runAwsCommand("init", { json: opts.json }, (progress) =>
        initApp(opts, progress),
      )
    })

  addDoctorCommand(aws)

  aws
    .command("deploy")
    .description(
      "Deploy the CDK app of `ctxpipe aws init` after the user approves the cost: runs doctor, does the fixes that doctor marks byDeploy, runs cdk deploy, and explains a failure.",
    )
    .option(
      "--yes",
      "The user approved the deploy and its monthly cost (required)",
    )
    .option(
      "--dir <path>",
      "The app folder of `ctxpipe aws init` (default: . or ./ctxpipe-aws)",
    )
    .option("--profile <name>", "The AWS profile")
    .option("--json", "Print one JSON object on stdout")
    .action(async (opts: DeployFlags & { json?: boolean }) => {
      await runAwsCommand("deploy", { json: !!opts.json }, async (progress) => {
        const { runDeploy } = await import("./deploy.js")
        return runDeploy(opts, progress)
      })
    })
  addVerifyCommand(aws)
  return aws
}
