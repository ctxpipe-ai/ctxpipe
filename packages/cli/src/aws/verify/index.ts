// `ctxpipe aws verify` (ADR-076 decision 2.4): proves that a deploy works,
// and ends with the next steps for the person. It makes read calls only. It
// needs only the stack name and the region; it reads `ctxpipe.aws.json` of
// the app folder when it is there.

import type { Stack } from "@aws-sdk/client-cloudformation"

import { runTargetChecks } from "../../checks/target.js"
import {
  awsCommand,
  createContext,
  type DoctorContext,
  errorText,
  skip,
} from "../doctor/context.js"
import { type DoctorFlags, resolveSettings } from "../doctor/settings.js"
import {
  type CheckResult,
  type CommandOutput,
  type Progress,
  UsageError,
} from "../result.js"
import {
  checkAdminIdentity,
  checkCaller,
  checkHost,
  checkServices,
  checkStack,
  stackOutput,
} from "./checks.js"

export type VerifyFlags = Omit<DoctorFlags, "domain"> & {
  /** The name of an environment variable that holds a ctxpipe API key. */
  apiKeyEnv?: string
}

interface VerifyOutput extends CommandOutput {
  /** The origin of the deploy, from the output `AppUrl` of the stack. */
  origin?: string
}

export async function runVerify(
  flags: VerifyFlags,
  progress: Progress,
): Promise<VerifyOutput> {
  const apiKey = readApiKey(flags.apiKeyEnv)
  const settings = await resolveSettings(flags)
  const context = createContext(settings)
  progress(
    `ctxpipe aws verify: stack ${settings.stackName}, region ${settings.region}${settings.app ? `, app folder ${settings.app.dir}` : ""}`,
  )

  const caller = await checkCaller(context)
  const { result: stackResult, stack } =
    caller.status === "pass"
      ? await checkStack(context).catch((error: unknown) => ({
          result: failed("stack.status", error),
          stack: undefined,
        }))
      : {
          result: skip("stack.status", "Needs aws.credentials."),
          stack: undefined,
        }
  const run = (
    id: string,
    check: (stack: Stack) => Promise<CheckResult>,
  ): Promise<CheckResult> =>
    stack
      ? check(stack).catch((error: unknown) => failed(id, error))
      : Promise.resolve(skip(id, "Needs stack.status."))

  progress("Checking the ECS services, the hosts and SES")
  const resources = await Promise.all([
    run("ecs.services", () => checkServices(context)),
    run("sandbox.host", (s) => checkHost(context, "sandbox.host", s)),
    run("knowledge.store", (s) => checkHost(context, "knowledge.store", s)),
    run("ses.admin", () => checkAdminIdentity(context)),
  ])

  const origin = stack && stackOutput(stack, "AppUrl")
  let targets: CheckResult[]
  if (origin) {
    progress(`Running the target checks against ${origin}`)
    // External DNS (ADR-076 decision 7.2): when the origin does not answer,
    // possibly the DNS admin did not add the records of the output
    // DnsRecords yet. A stack with a Route 53 zone writes its own records.
    const dnsRecords = {
      command: awsCommand(
        context.settings,
        "cloudformation",
        "describe-stacks",
        "--stack-name",
        context.settings.stackName,
        "--query",
        "Stacks[0].Outputs[?contains(OutputKey, 'DnsRecords')].OutputValue",
        "--output",
        "text",
      ),
      say: `If the DNS of ${new URL(origin).hostname} is not in Route 53, the records of the stack output DnsRecords must be in DNS. The command prints them. Ask your DNS admin to add each record that is missing, then run verify again.`,
    }
    targets = (await runTargetChecks({ baseUrl: origin, apiKey })).map((c) =>
      c.id === "target.status" && c.status === "fail"
        ? { ...c, fix: dnsRecords }
        : c,
    )
  } else {
    // The target checks of `ctxpipe/checks` need the origin. A complete stack
    // with no origin is no working deploy.
    targets = [
      stack
        ? {
            id: "target",
            status: "fail",
            detail:
              "The stack has no output AppUrl, so the target checks cannot run.",
          }
        : skip("target", "Needs stack.status."),
    ]
  }

  const checks = [caller, stackResult, ...resources, ...targets]
  return {
    checks,
    ...(origin ? { origin } : {}),
    ...(origin && !checks.some((c) => c.status === "fail")
      ? { nextSteps: nextSteps(context, origin) }
      : {}),
  }
}

/**
 * A check that could not run fails: verify proves a working deploy, so a
 * denied read call is no pass.
 */
function failed(id: string, error: unknown): CheckResult {
  return {
    id,
    status: "fail",
    detail: `The check could not run: ${errorText(error)}`,
  }
}

/** The value of the variable that `--api-key-env` names. */
function readApiKey(name: string | undefined): string | undefined {
  if (name === undefined) return undefined
  const value = process.env[name]?.trim()
  if (!value)
    throw new UsageError(
      `--api-key-env names the environment variable ${name}, but it is not set. Set it to a ctxpipe API key, or leave out --api-key-env.`,
    )
  return value
}

/** The steps for the person after a working deploy (ADR-076 decision 5). */
function nextSteps(context: DoctorContext, origin: string): string[] {
  const admin = context.settings.adminEmail ?? "the admin address"
  return [
    `Open ${origin} and sign up with ${admin}.`,
    "Connect GitHub: in ctxpipe, open Connectors, select Add connection, then Connect on the GitHub row. The wizard tells you how to make the GitHub App of your deploy. See https://docs.ctxpipe.ai/docs/self-hosting/github",
  ]
}
