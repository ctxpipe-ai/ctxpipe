// `ctxpipe aws doctor`: each known blocker before a deploy, with its fix
// (ADR-076 decision 2.2). It makes read calls only, and one small call to
// each Bedrock model; it changes nothing in the account.

import type { CheckResult, CommandOutput, Progress } from "../result.js"
import { checkCredentials, checkNode, checkRegion } from "./checks/account.js"
import { checkBedrockModels, checkBedrockQuotas } from "./checks/bedrock.js"
import { checkDecisionKey } from "./checks/decision-key.js"
import {
  checkCertificate,
  checkDelegation,
  checkRecord,
  checkZone,
} from "./checks/dns.js"
import {
  checkNetwork,
  newVpcZoneWithoutAgents,
  otherVpcs,
} from "./checks/network.js"
import { checkComputeQuotas } from "./checks/quotas.js"
import { checkSesIdentity, checkSesSandbox } from "./checks/ses.js"
import {
  checkAuroraVersion,
  checkBootstrap,
  checkStackState,
} from "./checks/stack.js"
import { createContext, resultOfError, skip, type Zone } from "./context.js"
import { type DeploymentNeeds, loadNeeds } from "./needs.js"
import { type DoctorFlags, resolveSettings } from "./settings.js"

/** Runs a check; an error of the check becomes its result. */
async function runCheck(
  id: string,
  check: () => Promise<CheckResult>,
): Promise<CheckResult> {
  try {
    return await check()
  } catch (error) {
    return resultOfError(id, error)
  }
}

/** The result of doctor: the checks, and the monthly cost of the size after `init`. */
interface DoctorOutput extends CommandOutput {
  monthlyCostUsd?: number
}

export async function runDoctor(
  flags: DoctorFlags,
  progress: Progress,
): Promise<DoctorOutput> {
  const settings = await resolveSettings(flags)
  const context = createContext(settings)
  progress(
    `ctxpipe aws doctor: ${settings.app ? `app folder ${settings.app.dir}` : "no app folder yet"}, region ${settings.region}, stack ${settings.stackName}`,
  )
  const signIn = await checkCredentials(context).catch((error: unknown) => ({
    result: resultOfError("aws.credentials", error),
    account: undefined,
  }))
  const credentials = signIn.result
  const account = signIn.account ?? ""
  const signedIn =
    !!account &&
    (credentials.status === "pass" || credentials.status === "warn")
  // Each check below calls AWS, so it runs only with valid credentials.
  const run = (id: string, check: () => Promise<CheckResult>) =>
    signedIn
      ? runCheck(id, check)
      : Promise.resolve(skip(id, "Needs aws.credentials."))

  const { domain } = settings
  const found: { result: CheckResult; zone?: Zone } = !domain
    ? {
        result: skip(
          "dns.zone",
          "No domain yet: give --domain, or run `ctxpipe aws init`.",
        ),
      }
    : !signedIn
      ? { result: skip("dns.zone", "Needs aws.credentials.") }
      : await checkZone(context, domain).catch((error: unknown) => ({
          result: resultOfError("dns.zone", error),
        }))
  const { zone } = found
  // No Route 53 zone of the account holds the domain (ADR-076 decision 7.2).
  const external = found.result.status === "skip" && signedIn && !!domain
  const loaded = await loadNeeds(settings.app)
  const { needs } = loaded
  const withZone = (
    id: string,
    check: (zone: Zone, domain: string) => Promise<CheckResult>,
  ) =>
    zone && domain
      ? run(id, () => check(zone, domain))
      : Promise.resolve(
          skip(
            id,
            external
              ? "External DNS: no Route 53 zone of this account holds the domain."
              : "Needs dns.zone.",
          ),
        )
  // The checks of the facts of a release need the construct of the app.
  const withNeeds = (
    id: string,
    check: (needs: DeploymentNeeds) => Promise<CheckResult>,
  ): Promise<CheckResult> =>
    needs
      ? run(id, () => check(needs))
      : Promise.resolve({ id, status: loaded.status, detail: loaded.reason })

  const certificate =
    domain && (external || settings.app?.config.certificateArn)
      ? run("dns.certificate", () => checkCertificate(context, domain))
      : Promise.resolve(
          skip(
            "dns.certificate",
            zone
              ? "The stack makes the certificate and validates it in the Route 53 zone."
              : "Needs dns.zone.",
          ),
        )
  const { vpcId } = settings
  const network = vpcId
    ? run("network.vpc", () => checkNetwork(context, vpcId))
    : run("network.vpc", async () => {
        const zone = await newVpcZoneWithoutAgents(context)
        if (zone)
          return {
            id: "network.vpc",
            status: "fail",
            detail: `The stack makes a new VPC with its agent sandboxes in ${zone}, and that Availability Zone does not offer their instance type. No agent task could start.`,
            fix: {
              say: "Deploy into a VPC of your own, with a private subnet in a zone that has the instance type (--vpc-id of ctxpipe aws init), or deploy in another region.",
            },
          }
        const others = settings.app ? undefined : await otherVpcs(context)
        return skip(
          "network.vpc",
          !others
            ? "The stack makes a new VPC."
            : others.length === 0
              ? "A new VPC: the region has no VPC other than the default VPC."
              : `A new VPC, unless the user wants one of the VPCs of the region: ${others.join(", ")}. Ask the allowed question vpc, then give --vpc-id to init for a VPC of the user.`,
        )
      })

  progress(
    "Checking the region, network, DNS, stack, SES, Bedrock, quotas and the decision key",
  )
  const checks = await Promise.all([
    run("aws.region", () => checkRegion(context)),
    network,
    found.result,
    withZone("dns.delegation", (z) => checkDelegation(context, z)),
    withZone("dns.record", (z, d) => checkRecord(context, z, d)),
    certificate,
    withNeeds("cdk.bootstrap", (n) => checkBootstrap(context, n, account)),
    run("stack.state", () => checkStackState(context)),
    withNeeds("ses.identity", (n) =>
      checkSesIdentity(context, n.ses.senderDomain),
    ),
    run("ses.sandbox", () => checkSesSandbox(context, needs?.ses.senderDomain)),
    withNeeds("bedrock.models", (n) => checkBedrockModels(context, n)),
    withNeeds("bedrock.quotas", (n) => checkBedrockQuotas(context, n)),
    withNeeds("quotas.compute", (n) => checkComputeQuotas(context, n)),
    withNeeds("aurora.version", (n) => checkAuroraVersion(context, n)),
    run("decision.key", () => checkDecisionKey(context)),
  ])
  return {
    checks: [checkNode(), credentials, ...checks],
    ...(needs ? { monthlyCostUsd: needs.monthlyCostUsd.total } : {}),
  }
}
