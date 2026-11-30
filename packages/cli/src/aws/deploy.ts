// `ctxpipe aws deploy --yes` (ADR-076 decision 2.3): a deploy that stops
// before a known blocker, does the fixes that doctor marks `byDeploy`, and
// explains a failure. It deploys the app folder of `ctxpipe aws init`.

import { join } from "node:path"

import {
  CloudFormationClient,
  DescribeStackEventsCommand,
} from "@aws-sdk/client-cloudformation"
import {
  CreateSecretCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"
import { CreateEmailIdentityCommand, SESv2Client } from "@aws-sdk/client-sesv2"
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts"

import { decisionKeySecretName } from "./app-config.js"
import {
  type DeployFailure,
  deployFailure,
  type KnownCause,
  knownCauses,
} from "./deploy-failure.js"
import {
  createContext,
  type DoctorContext,
  errorMessage,
  errorName,
} from "./doctor/context.js"
import { runDoctor } from "./doctor/index.js"
import { loadNeeds } from "./doctor/needs.js"
import { type AppFolder, resolveSettings } from "./doctor/settings.js"
import {
  type CheckResult,
  type CommandOutput,
  type Progress,
  requireFlags,
} from "./result.js"
import { runProcess } from "./run-process.js"

/**
 * No flag changes a setting of the app: `bin/app.ts` reads them from
 * `ctxpipe.aws.json`, so a flag would deploy another stack than doctor
 * checked.
 */
export interface DeployFlags {
  yes?: boolean
  dir?: string
  profile?: string
}

/** The evidence of a failed `cdk deploy`, and the known causes in it. */
interface DeployReport {
  /** The evidence, or the error that stopped the read of it. */
  evidence: DeployFailure | { error: string }
  causes: KnownCause[]
}

interface DeployOutput extends CommandOutput {
  dir?: string
  /** The outputs of the stack, after a deploy that ended. */
  outputsFile?: string
  failure?: DeployReport
}

const stops = (checks: CheckResult[]) =>
  checks.some((c) => c.status === "fail" || c.status === "needs_person")

export async function runDeploy(
  flags: DeployFlags,
  progress: Progress,
): Promise<DeployOutput> {
  if (!flags.yes) requireFlags({ "--yes": undefined })
  const doctorFlags = { dir: flags.dir, profile: flags.profile }
  const settings = await resolveSettings(doctorFlags)
  const { app } = settings
  if (!app)
    return {
      checks: [
        {
          id: "deploy.app",
          status: "fail",
          detail: `No app folder with ctxpipe.aws.json in ${flags.dir ?? ". or ./ctxpipe-aws"}.`,
          fix: {
            say: "Run `ctxpipe aws init` first, or give --dir with the folder that it wrote.",
          },
        },
      ],
    }
  const { dir } = app

  progress("ctxpipe aws deploy: running doctor.")
  const first = await runDoctor(doctorFlags, progress)
  if (stops(first.checks)) return { checks: first.checks, dir }

  // The fixes of the `byDeploy` warnings, in the order of ADR-076 2.3.
  const context = createContext(settings)
  const fixes: [string, () => Promise<CheckResult | undefined>][] = [
    ["decision.key", () => makeDecisionKeySecret(context)],
    ["ses.sandbox", () => makeAdminIdentity(context, app)],
    ["cdk.bootstrap", () => bootstrap(context, dir, progress)],
  ]
  const steps: CheckResult[] = []
  for (const [id, fix] of fixes) {
    const check = first.checks.find((c) => c.id === id)
    if (check?.status !== "warn" || !check.fix?.byDeploy) continue
    const step = await fix()
    if (!step) continue
    steps.push(step)
    if (step.status === "fail")
      return { checks: [...first.checks, ...steps], dir }
  }

  progress("ctxpipe aws deploy: running doctor again.")
  const second = await runDoctor(doctorFlags, progress)
  const checks = [...second.checks, ...steps]
  if (stops(second.checks)) return { checks, dir }

  const { stackName } = settings
  progress(`ctxpipe aws deploy: running cdk deploy of the stack ${stackName}.`)
  const watch = watchForFailure(context)
  const deploy = await runProcess(
    "npx",
    [
      "--no",
      "--",
      "cdk",
      "deploy",
      stackName,
      "--require-approval",
      "never",
      "--tags",
      `${stackTag.Key}=${stackName}`,
      "--outputs-file",
      "cdk-outputs.json",
      ...profileArgs(context),
    ],
    dir,
  )
  const early = await watch.stop()
  if (deploy.code === 0) {
    const outputsFile = join(dir, "cdk-outputs.json")
    checks.push({
      id: "cdk.deploy",
      status: "pass",
      detail: `cdk deploy ended. The outputs of the stack ${stackName} are in ${outputsFile}. Run \`ctxpipe aws verify\` next.`,
    })
    return { checks, dir, outputsFile }
  }

  progress("ctxpipe aws deploy: cdk deploy failed; reading the evidence.")
  const evidence = early ?? (await readFailure(context))
  const causes = knownCauses(
    "error" in evidence ? undefined : evidence,
    deploy.tail,
  )
  checks.push({
    id: "cdk.deploy",
    status: "fail",
    detail: `cdk deploy failed (exit ${deploy.code}):\n${deploy.tail}`,
    fix: {
      say:
        causes.length > 0
          ? `Known causes: ${causes.map((c) => `${c.check} (${c.fix.say})`).join(" ")}`
          : "No known cause. The failed stack events, the stopped ECS tasks and the target health are in the failure evidence.",
    },
  })
  return { checks, dir, failure: { evidence, causes } }
}

/** The tag of each resource that deploy makes, so that a sweep finds it. */
const stackTag = { Key: "ctxpipe:stack" }

const profileArgs = (context: DoctorContext) =>
  context.settings.profile ? ["--profile", context.settings.profile] : []

const failed = (id: string, error: unknown, hide?: string): CheckResult => {
  const message = `${errorName(error) || "Error"}: ${errorMessage(error)}`
  return {
    id,
    status: "fail",
    detail: hide ? message.replaceAll(hide, "<hidden>") : message,
  }
}

/** The secret of the decision-model key, from OPENROUTER_API_KEY. It never prints the key. */
async function makeDecisionKeySecret(
  context: DoctorContext,
): Promise<CheckResult> {
  const id = "deploy.decisionKey"
  const name = decisionKeySecretName(context.settings.stackName)
  const key = process.env.OPENROUTER_API_KEY?.trim() ?? ""
  try {
    await new SecretsManagerClient(context.aws()).send(
      new CreateSecretCommand({
        Name: name,
        Description: "The OpenRouter key of the ctxpipe decision model.",
        SecretString: key,
        Tags: [{ ...stackTag, Value: context.settings.stackName }],
      }),
    )
  } catch (error) {
    if (errorName(error) === "ResourceExistsException")
      return {
        id,
        status: "pass",
        detail: `The secret ${name} is there already.`,
      }
    return failed(id, error, key)
  }
  return {
    id,
    status: "pass",
    detail: `Made the secret ${name} from OPENROUTER_API_KEY.`,
  }
}

/**
 * In the SES sandbox, SES sends only to verified addresses. The stack
 * verifies its sender domain, so an admin address in that domain needs no
 * identity.
 */
async function makeAdminIdentity(
  context: DoctorContext,
  app: AppFolder,
): Promise<CheckResult | undefined> {
  const id = "deploy.sesAdmin"
  const { adminEmail } = app.config
  const { needs } = await loadNeeds(app)
  const sender = needs?.ses.senderDomain
  if (sender && adminEmail.toLowerCase().endsWith(`@${sender}`))
    return undefined
  const fix = {
    say: `AWS sent a mail with a verification link to ${adminEmail}. Click the link, then sign up with ${adminEmail} as the first user. Teammates get mail only after you ask for SES production access.`,
    wait: "minutes",
  }
  try {
    await new SESv2Client(context.aws()).send(
      new CreateEmailIdentityCommand({
        EmailIdentity: adminEmail,
        Tags: [{ ...stackTag, Value: context.settings.stackName }],
      }),
    )
  } catch (error) {
    if (errorName(error) !== "AlreadyExistsException")
      return failed(id, error)
    return {
      id,
      status: "pass",
      detail: `${adminEmail} is an SES identity already.`,
    }
  }
  return {
    id,
    status: "warn",
    detail: `Made ${adminEmail} an SES email identity: it needs the click on the verification link.`,
    fix,
  }
}

async function bootstrap(
  context: DoctorContext,
  dir: string,
  progress: Progress,
): Promise<CheckResult> {
  const id = "deploy.bootstrap"
  let account: string | undefined
  try {
    account = (
      await new STSClient(context.aws()).send(new GetCallerIdentityCommand({}))
    ).Account
  } catch (error) {
    return failed(id, error)
  }
  const target = `aws://${account}/${context.settings.region}`
  progress(`ctxpipe aws deploy: running cdk bootstrap ${target}.`)
  const run = await runProcess(
    "npx",
    ["--no", "--", "cdk", "bootstrap", target, ...profileArgs(context)],
    dir,
  )
  return run.code === 0
    ? { id, status: "pass", detail: `cdk bootstrap ${target} ended.` }
    : {
        id,
        status: "fail",
        detail: `cdk bootstrap ${target} failed (exit ${run.code}):\n${run.tail}`,
      }
}

const readFailure = (context: DoctorContext) =>
  deployFailure(context.aws(), context.settings.stackName).catch(
    (error: unknown) => ({ error: errorMessage(error) }),
  )

/**
 * Reads the evidence at the first failed stack event of this deploy,
 * before the rollback deletes the ECS cluster and its stopped tasks.
 * `stop` ends the watch and gives the evidence, when it read any.
 */
function watchForFailure(context: DoctorContext): {
  stop: () => Promise<DeployReport["evidence"] | undefined>
} {
  // CloudFormation gives event times to the second.
  const since = Date.now() - 5_000
  const cfn = new CloudFormationClient(context.aws())
  let stopped = false
  let wake = () => {}
  const watch = (async () => {
    while (!stopped) {
      const failedNow = await cfn
        .send(
          new DescribeStackEventsCommand({
            StackName: context.settings.stackName,
          }),
        )
        .then(({ StackEvents = [] }) =>
          StackEvents.some(
            (e) =>
              e.ResourceStatus?.endsWith("_FAILED") &&
              (e.Timestamp?.getTime() ?? 0) >= since,
          ),
        )
        // No stack yet, or a throttle: look again later.
        .catch(() => false)
      if (failedNow) return readFailure(context)
      if (stopped) break
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 10_000)
        wake = () => {
          clearTimeout(timer)
          done()
        }
      })
    }
    return undefined
  })()
  return {
    stop: () => {
      stopped = true
      wake()
      return watch
    },
  }
}
