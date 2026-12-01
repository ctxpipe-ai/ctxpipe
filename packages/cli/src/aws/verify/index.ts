// `ctxpipe aws verify` (ADR-076 decision 2.4): proves that a deploy works,
// and ends with the next steps for the person. It makes read calls only. It
// needs only the stack name and the region; it reads `ctxpipe.aws.json` of
// the app folder when it is there.

import type { Stack } from "@aws-sdk/client-cloudformation"

import { runTargetChecks } from "../../checks/target.js"
import {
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
  checkExternalDns,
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
  const domain = origin ? new URL(origin).hostname : context.settings.domain
  const dns =
    stack && domain
      ? await checkExternalDns(context, stack, domain).catch(
          (error: unknown) => [failed("dns.resolve", error)],
        )
      : []
  let targets: CheckResult[]
  const unresolved = dns.some(
    (c) => c.id === "dns.resolve" && c.status !== "pass",
  )
  const login = origin && !unresolved && (await loginHost(origin))
  if (unresolved) {
    // The target checks need the domain to resolve. Their fetch errors would
    // hide the person step of dns.resolve.
    targets = [skip("target", "Needs dns.resolve.")]
  } else if (origin && login) {
    // A proxy in front of the origin (for example Cloudflare Access) sends
    // this host to its login. A device that passes the proxy (for example
    // with the WARP client of the organization) gets no redirect.
    targets = [
      {
        id: "target",
        status: "needs_person",
        detail: `${origin} sends this host to the login of ${login}, so the target checks cannot reach ctxpipe from here.`,
        fix: {
          say: `Open ${origin} in your browser, and sign in at ${login}. Tell me when ctxpipe shows its page. On a device that passes the login (for example with the WARP client of your organization), verify runs the target checks.`,
        },
      },
    ]
  } else if (origin) {
    progress(`Running the target checks against ${origin}`)
    targets = await runTargetChecks({ baseUrl: origin, apiKey })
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

  const checks = [caller, stackResult, ...resources, ...dns, ...targets]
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

/**
 * The host of a login that the origin sends a request to: a proxy in front
 * of the origin (for example Cloudflare Access). Undefined when the origin
 * answers itself, or does not answer (the target checks then fail).
 */
async function loginHost(origin: string): Promise<string | undefined> {
  try {
    const response = await fetch(new URL("/.status", origin), {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    })
    const location = response.headers.get("location")
    if (response.status < 300 || response.status >= 400 || !location)
      return undefined
    const host = new URL(location, origin).hostname
    return host === new URL(origin).hostname ? undefined : host
  } catch {
    return undefined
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
