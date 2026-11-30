// `ctxpipe aws verify` (ADR-076 decision 2.4): proves that a deploy works,
// and ends with the next steps for the person. It makes read calls only. It
// needs only the stack name and the region; it reads `ctxpipe.aws.json` of
// the app folder when it is there.

import { runTargetChecks } from "../../checks/target.js"
import {
  createContext,
  type DoctorContext,
  resultOfError,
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
} from "./checks.js"

export type VerifyFlags = Omit<DoctorFlags, "domain"> & {
  /** The name of an environment variable that holds a ctxpipe API key. */
  apiKeyEnv?: string
}

interface VerifyOutput extends CommandOutput {
  /** The origin of the deploy, from the output `AppUrl` of the stack. */
  origin?: string
}

/** The ids of the target checks of `ctxpipe/checks`, for a `skip` before them. */
const targetCheckIds = [
  "target.status",
  "target.ui",
  "target.oauth_metadata",
  "target.oauth_server",
  "target.mcp_challenge",
  "target.openapi",
  "target.mcp_read",
]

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
  const stack =
    caller.status === "pass"
      ? await checkStack(context).catch((error: unknown) => ({
          result: resultOfError("stack.status", error),
          outputs: undefined,
        }))
      : { result: skip("stack.status", "Needs aws.credentials.") }
  const { outputs } = stack
  const run = (id: string, check: () => Promise<CheckResult>) =>
    outputs
      ? check().catch((error: unknown) => resultOfError(id, error))
      : Promise.resolve(skip(id, "Needs stack.status."))

  progress("Checking the ECS services, the hosts and SES")
  const resources = await Promise.all([
    run("ecs.services", () => checkServices(context)),
    run("sandbox.host", () =>
      checkHost(context, "sandbox.host", outputs?.sandboxHostGroup),
    ),
    run("knowledge.store", () =>
      checkHost(context, "knowledge.store", outputs?.knowledgeStoreGroup),
    ),
    run("ses.admin", () => checkAdminIdentity(context)),
  ])

  const origin = outputs?.appUrl
  let targets: CheckResult[]
  if (origin) {
    progress(`Running the target checks against ${origin}`)
    targets = await runTargetChecks({ baseUrl: origin, apiKey })
  } else {
    targets = targetCheckIds.map((id) =>
      skip(
        id,
        outputs ? "The stack has no output AppUrl." : "Needs stack.status.",
      ),
    )
  }

  const checks = [caller, stack.result, ...resources, ...targets]
  return {
    checks,
    ...(origin ? { origin } : {}),
    ...(origin && !checks.some((c) => c.status === "fail")
      ? { nextSteps: nextSteps(context, origin) }
      : {}),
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
