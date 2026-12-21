// `ctxpipe aws deploy --yes` (ADR-076 decision 2.3): a deploy that stops
// before a known blocker, does the fixes that doctor marks `byDeploy`, and
// explains a failure. It deploys the app folder of `ctxpipe aws init`.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import {
  ACMClient,
  DescribeCertificateCommand,
  RequestCertificateCommand,
} from "@aws-sdk/client-acm"
import {
  CloudFormationClient,
  DescribeStackEventsCommand,
} from "@aws-sdk/client-cloudformation"
import {
  CreateSecretCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"
import { CreateEmailIdentityCommand, SESv2Client } from "@aws-sdk/client-sesv2"

import {
  decisionKeyEnv,
  decisionKeySecretName,
  readAppConfig,
  writeAppConfig,
} from "./app-config.js"
import {
  type DeployFailure,
  deployFailure,
  type KnownCause,
  knownCauses,
} from "./deploy-failure.js"
import {
  type DnsRecord,
  findCertificate,
  parseDnsRecords,
  recordLines,
} from "./doctor/checks/dns.js"
import {
  createContext,
  type DoctorContext,
  errorMessage,
  errorName,
  errorText,
  profileArgs,
  stackIsMissing,
} from "./doctor/context.js"
import { runDoctor } from "./doctor/index.js"
import { resolveSettings } from "./doctor/settings.js"
import {
  type CheckResult,
  type CommandOutput,
  exitCodeOf,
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
  /** External DNS: the records for the DNS admin, after a deploy that ended. */
  dnsRecords?: DnsRecord[]
  failure?: DeployReport
}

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
  if (exitCodeOf(first.checks) !== 0) return { checks: first.checks, dir }

  // The fixes of the `byDeploy` warnings, in the order of ADR-076 2.3.
  const context = createContext(settings)
  const fixes: [string, () => Promise<CheckResult>][] = [
    ["decision.key", () => makeDecisionKeySecret(context)],
    ["ses.sandbox", () => makeAdminIdentity(context, app.config.adminEmail)],
    ["dns.certificate", () => ensureCertificate(context, dir, progress)],
    ["cdk.bootstrap", () => bootstrap(context, dir, progress)],
  ]
  const steps: CheckResult[] = []
  for (const [id, fix] of fixes) {
    const check = first.checks.find((c) => c.id === id)
    if (check?.status !== "warn" || !check.fix?.byDeploy) continue
    const step = await fix()
    steps.push(step)
    if (step.status === "fail")
      return { checks: [...first.checks, ...steps], dir }
  }

  progress("ctxpipe aws deploy: running doctor again.")
  const second = await runDoctor(doctorFlags, progress)
  const checks = [...second.checks, ...steps]
  if (exitCodeOf(second.checks) !== 0) return { checks, dir }

  const { stackName } = settings
  progress(`ctxpipe aws deploy: running cdk deploy of the stack ${stackName}.`)
  const watch = await watchForFailure(context)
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
      ...profileArgs(context.settings),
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
    const dnsRecords = dnsRecordsOf(outputsFile, stackName)
    if (dnsRecords.length === 0) return { checks, dir, outputsFile }
    checks.push({
      id: "dns.records",
      status: "needs_person",
      detail: `External DNS: ${dnsRecords.length} records of the stack are not in a Route 53 zone of the account.`,
      fix: {
        say: `Ask your DNS admin to add these records (DNS only, not proxied, unless your proxy admits the origin), then run \`ctxpipe aws verify\`: ${recordLines(dnsRecords)}.`,
        wait: "minutes",
      },
    })
    return { checks, dir, outputsFile, dnsRecords }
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
          ? `Known causes: ${causes.map((c) => `${c.check} (${c.say})`).join(" ")}`
          : "No known cause. The failed stack events, the stopped ECS tasks and the target health are in the failure evidence.",
    },
  })
  return { checks, dir, failure: { evidence, causes } }
}

/** The tag of each resource that deploy makes, so that a sweep finds it. */
const stackTag = { Key: "ctxpipe:stack" }

const failed = (id: string, error: unknown, hide?: string): CheckResult => {
  const message = errorText(error)
  return {
    id,
    status: "fail",
    detail: hide ? message.replaceAll(hide, "<hidden>") : message,
  }
}

/**
 * The secret of the decision-model key (`apiKeySecret` of the app), from
 * DECISION_MODEL_API_KEY. Doctor marks this fix only for a secret name, not
 * for an ARN. It never prints the key.
 */
async function makeDecisionKeySecret(
  context: DoctorContext,
): Promise<CheckResult> {
  const id = "deploy.decisionKey"
  const decision = context.settings.app?.config.decisionModel
  if (!decision) return { id, status: "skip", detail: "No app folder." }
  // Deploy makes only the default secret of the endpoint: a key never goes
  // to a secret that the config names.
  if (decision.apiKeySecret)
    return {
      id,
      status: "skip",
      detail: `The secret ${decision.apiKeySecret} is not the default secret: put the key in it.`,
    }
  const name = decisionKeySecretName(context.settings.stackName, decision)
  const key = process.env[decisionKeyEnv]?.trim() ?? ""
  const provider = decision.provider
  try {
    await new SecretsManagerClient(context.aws()).send(
      new CreateSecretCommand({
        Name: name,
        Description: `The API key of the ctxpipe decision model (${provider}${decision.baseUrl ? ` at ${decision.baseUrl}` : ""}).`,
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
    detail: `Made the secret ${name} from ${decisionKeyEnv}.`,
  }
}

/**
 * In the SES sandbox, SES sends only to verified addresses. Doctor marks
 * this fix only for an admin address outside the sender domain of the
 * stack, which the stack verifies itself.
 */
async function makeAdminIdentity(
  context: DoctorContext,
  adminEmail: string,
): Promise<CheckResult> {
  const id = "deploy.sesAdmin"
  try {
    await new SESv2Client(context.aws()).send(
      new CreateEmailIdentityCommand({
        EmailIdentity: adminEmail,
        Tags: [{ ...stackTag, Value: context.settings.stackName }],
      }),
    )
  } catch (error) {
    if (errorName(error) !== "AlreadyExistsException") return failed(id, error)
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
    fix: {
      say: `AWS sent a mail with a verification link to ${adminEmail}. Click the link, then sign up with ${adminEmail} as the first user. Teammates get mail only after you ask for SES production access.`,
      wait: "minutes",
    },
  }
}

/**
 * External DNS: the certificate of the domain. It names an ACM certificate
 * that covers the domain, else it requests one with DNS validation. It
 * writes the ARN into ctxpipe.aws.json. The second doctor run then gives
 * the validation record for the DNS admin.
 */
async function ensureCertificate(
  context: DoctorContext,
  dir: string,
  progress: Progress,
): Promise<CheckResult> {
  const id = "deploy.certificate"
  const config = readAppConfig(dir)
  if (!config) throw new Error(`${dir} has no ctxpipe.aws.json`)
  const { domain } = config
  const acm = new ACMClient(context.aws())
  let arn: string
  try {
    const found = await findCertificate(context.aws(), domain)
    if (found) arn = found.arn
    else {
      progress(`ctxpipe aws deploy: requesting the certificate of ${domain}.`)
      const requested = await acm.send(
        new RequestCertificateCommand({
          DomainName: domain,
          ValidationMethod: "DNS",
          // A second run in the same hour gives the same certificate.
          IdempotencyToken: context.settings.stackName
            .replace(/\W/g, "")
            .slice(0, 32),
          Tags: [{ ...stackTag, Value: context.settings.stackName }],
        }),
      )
      if (!requested.CertificateArn)
        throw new Error("ACM gave no certificate ARN")
      arn = requested.CertificateArn
      await waitForValidationRecord(acm, arn)
    }
  } catch (error) {
    return failed(id, error)
  }
  writeAppConfig(dir, { ...config, certificateArn: arn })
  return {
    id,
    status: "pass",
    detail: `Wrote the certificate ${arn} of ${domain} into ctxpipe.aws.json.`,
  }
}

/**
 * ACM adds the validation record to a new certificate some seconds after the
 * request. The wait is for the doctor run that follows the fixes in this
 * deploy: it then gives the record to the person at once, and the agent does
 * not have to run doctor again only to get it.
 */
async function waitForValidationRecord(
  acm: ACMClient,
  arn: string,
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const { Certificate } = await acm.send(
      new DescribeCertificateCommand({ CertificateArn: arn }),
    )
    if (Certificate?.DomainValidationOptions?.some((o) => o.ResourceRecord))
      return
    await new Promise((done) => setTimeout(done, 3_000))
  }
}

/**
 * The records of the stack output `DnsRecords` (ADR-076 decision 7.1),
 * from the outputs file of cdk deploy. CDK gives the output a generated
 * key, for example `CtxPipeOutputsDnsRecords1A2B3C4D`.
 */
function dnsRecordsOf(outputsFile: string, stackName: string): DnsRecord[] {
  if (!existsSync(outputsFile)) return []
  const outputs = (
    JSON.parse(readFileSync(outputsFile, "utf8")) as Record<
      string,
      Record<string, string>
    >
  )[stackName]
  const key = Object.keys(outputs ?? {}).find((k) =>
    /^(?:[A-Za-z0-9]*Outputs)?DnsRecords(?:[0-9A-F]{8})?$/.test(k),
  )
  if (!outputs || !key) return []
  return parseDnsRecords(outputs[key])
}

/** `cdk bootstrap` of the account and the region of the stack of the app. */
async function bootstrap(
  context: DoctorContext,
  dir: string,
  progress: Progress,
): Promise<CheckResult> {
  const id = "deploy.bootstrap"
  progress("ctxpipe aws deploy: running cdk bootstrap.")
  const run = await runProcess(
    "npx",
    ["--no", "--", "cdk", "bootstrap", ...profileArgs(context.settings)],
    dir,
  )
  return run.code === 0
    ? { id, status: "pass", detail: "cdk bootstrap ended." }
    : {
        id,
        status: "fail",
        detail: `cdk bootstrap failed (exit ${run.code}):\n${run.tail}`,
      }
}

const readFailure = (context: DoctorContext) =>
  deployFailure(context.aws(), context.settings.stackName).catch(
    (error: unknown) => ({ error: errorMessage(error) }),
  )

/**
 * Reads the evidence at the first failed stack event of this deploy,
 * before the rollback deletes the ECS cluster and its stopped tasks. It
 * reads the events before `cdk deploy` starts, so that an older failure
 * does not count. `stop` ends the watch and gives the evidence, when it
 * read any.
 */
async function watchForFailure(context: DoctorContext): Promise<{
  stop: () => Promise<DeployFailure | undefined>
}> {
  const cfn = new CloudFormationClient(context.aws())
  const stackEvents = () =>
    cfn
      .send(
        new DescribeStackEventsCommand({
          StackName: context.settings.stackName,
        }),
      )
      .then(
        ({ StackEvents = [] }) => StackEvents,
        // A throttle or a short AWS error gives no events: look again later.
        (error: unknown) => (stackIsMissing(error) ? [] : undefined),
      )
  let before = (await stackEvents())?.map((e) => e.EventId)
  let stopped = false
  let wake = () => {}
  const watch = (async () => {
    // After `stop`, it looks once more: a failure can come during a sleep.
    for (;;) {
      const events = await stackEvents()
      before ??= events?.map((e) => e.EventId)
      const failedNow = events?.some(
        (e) =>
          e.ResourceStatus?.endsWith("_FAILED") && !before?.includes(e.EventId),
      )
      if (failedNow) {
        const evidence = await readFailure(context)
        // After an error of the read, try again at the next look.
        if (!("error" in evidence)) return evidence
      }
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
