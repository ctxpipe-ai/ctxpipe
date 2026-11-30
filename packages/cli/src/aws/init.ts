// `ctxpipe aws init` (ADR-076 decisions 2.1 and 7.2): writes the CDK app of
// ctxpipe in a new folder, then runs `npm install` and `cdk synth`. Its only
// AWS calls are reads: the region of the profile, the Route 53 hosted zones,
// the ACM certificates, and the VPC of `--vpc-id` with its subnets.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

import {
  ACMClient,
  DescribeCertificateCommand,
  paginateListCertificates,
} from "@aws-sdk/client-acm"
import {
  paginateListHostedZones,
  Route53Client,
} from "@aws-sdk/client-route-53"
import { fromNodeProviderChain } from "@aws-sdk/credential-providers"

import {
  type AppSize,
  appConfigFile,
  type AwsAppConfig,
  certificateArnPattern,
  isIpv4Cidr,
  profileName,
  sizes,
  writeAppConfig,
} from "./app-config.js"
import { appTs, cdkJson, packageJson } from "./app-template.js"
import { networkOfVpc } from "./doctor/checks/network.js"
import { normalizeName } from "./doctor/settings.js"
import {
  type CheckResult,
  type CommandOutput,
  type Progress,
  requireFlags,
  UsageError,
} from "./result.js"
import { runProcess } from "./run-process.js"

export interface InitFlags {
  domain?: string
  adminEmail?: string
  region?: string
  profile?: string
  size?: string
  stackName?: string
  dir?: string
  vpcId?: string
  /** Comma-separated ids of the private subnets of `--vpc-id` that only ctxpipe uses. */
  privateSubnetIds?: string
  certificateArn?: string
  /** Comma-separated CIDRs; the word `cloudflare` gives the published Cloudflare ranges. */
  allowedCidrs?: string
}

const constructPackage = "@ctxpipe/aws-cdk"
// The first construct version whose API the app template uses (optional
// Bedrock models, no orgSlug).
const firstConstructMajor = 4

/** The checks of init, with the app folder and its config once init wrote them. */
interface InitOutput extends CommandOutput {
  dir?: string
  config?: AwsAppConfig
}

export async function initApp(
  flags: InitFlags,
  progress: Progress,
  cwd: string = process.cwd(),
): Promise<InitOutput> {
  requireFlags({ "--domain": flags.domain, "--admin-email": flags.adminEmail })
  const domain = (flags.domain ?? "").trim().toLowerCase().replace(/\.$/, "")
  const adminEmail = (flags.adminEmail ?? "").trim()
  const size = (flags.size ?? "small") as AppSize
  const stackName = flags.stackName ?? "Ctxpipe"
  const dir = resolve(cwd, flags.dir ?? "ctxpipe-aws")
  if (
    !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
      domain,
    )
  )
    throw new UsageError(
      `--domain must be a DNS name, for example ctxpipe.example.com (got "${flags.domain}")`,
    )
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(adminEmail))
    throw new UsageError(`--admin-email must be an email address`)
  if (flags.profile !== undefined && !profileName.test(flags.profile))
    throw new UsageError(
      "--profile must be an AWS profile name: letters, digits and _ . + @ -",
    )
  if (!sizes.includes(size))
    throw new UsageError(`--size must be one of ${sizes.join(", ")}`)
  if (!/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(stackName))
    throw new UsageError(
      "--stack-name must start with a letter and hold only letters, digits and hyphens",
    )
  if (flags.vpcId !== undefined && !/^vpc-[0-9a-f]+$/.test(flags.vpcId))
    throw new UsageError("--vpc-id must be a VPC id, for example vpc-0abc123")
  const privateSubnetIds = flags.privateSubnetIds
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean)
  if (
    privateSubnetIds &&
    (!flags.vpcId ||
      privateSubnetIds.length === 0 ||
      !privateSubnetIds.every((id) => /^subnet-[0-9a-f]+$/.test(id)))
  )
    throw new UsageError(
      "--private-subnet-ids must be subnet ids of --vpc-id, separated by commas, for example subnet-0abc1,subnet-0abc2",
    )
  if (
    flags.certificateArn !== undefined &&
    !certificateArnPattern.test(flags.certificateArn)
  )
    throw new UsageError(
      "--certificate-arn must be the ARN of an ACM certificate, for example arn:aws:acm:us-east-1:111122223333:certificate/…",
    )
  const cidrItems = flags.allowedCidrs
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean)
  if (
    cidrItems &&
    (cidrItems.length === 0 ||
      !cidrItems.every((item) => item === "cloudflare" || isIpv4Cidr(item)))
  )
    throw new UsageError(
      "--allowed-cidrs must be IPv4 CIDRs separated by commas (for example 203.0.113.0/24), or the word cloudflare",
    )
  if (
    existsSync(dir) &&
    readdirSync(dir).length > 0 &&
    !existsSync(join(dir, appConfigFile))
  )
    throw new UsageError(
      `The folder ${dir} is not empty and holds no ${appConfigFile}. Give another --dir.`,
    )

  const checks: CheckResult[] = []
  const profile = flags.profile
  const region =
    flags.region ??
    (await new Route53Client({ ...(profile ? { profile } : {}) }).config
      .region()
      .catch(() => undefined)) ??
    "us-east-1"
  const certificateRegion = flags.certificateArn?.split(":")[3]
  if (certificateRegion && certificateRegion !== region)
    throw new UsageError(
      `--certificate-arn must be a certificate of the region of the stack, ${region} (it is of ${certificateRegion})`,
    )
  progress(`Region: ${region}. Finding the Route 53 hosted zone of ${domain}.`)

  const zone = await findHostedZone(domain, profile)
  checks.push(zone.check)
  if (zone.check.status !== "pass" && zone.check.status !== "skip")
    return { checks }

  const aws = { region, credentials: fromNodeProviderChain({ profile }) }
  let network: AwsAppConfig["network"]
  if (flags.vpcId) {
    progress(`Reading the VPC ${flags.vpcId} and its subnets.`)
    const read = await networkOfVpc(aws, flags.vpcId, privateSubnetIds).catch(
      (err: unknown) => ({
        check: awsErrorCheck(err, profile, "network.vpc", "Reading the VPC"),
        network: undefined,
      }),
    )
    checks.push(read.check)
    if (!read.network) return { checks }
    network = read.network
  }

  // External DNS: the stack cannot make the certificate, so the app
  // names an issued certificate of the domain, if one is there.
  let certificateArn = flags.certificateArn
  if (!certificateArn && !zone.found) {
    progress(`Finding an issued ACM certificate of ${domain}.`)
    const found = await findCertificate(aws, domain).catch((err: unknown) =>
      awsErrorCheck(
        err,
        profile,
        "dns.certificate",
        "Listing the ACM certificates",
      ),
    )
    if (found && "id" in found) {
      checks.push(found)
      return { checks }
    }
    if (found?.status === "ISSUED") certificateArn = found.arn
    checks.push(
      certificateArn
        ? {
            id: "dns.certificate",
            status: "pass",
            detail: `External DNS: the issued certificate ${certificateArn} covers ${domain}.`,
          }
        : {
            id: "dns.certificate",
            status: "warn",
            detail: `External DNS: no issued ACM certificate of ${region} covers ${domain}.`,
            fix: {
              byDeploy: true,
              say: `ctxpipe aws deploy requests the certificate for ${domain}. Then the DNS admin adds its validation record.`,
            },
          },
    )
  }

  let allowedCidrs: string[] | undefined
  if (cidrItems) {
    const cidrs = await expandCidrs(cidrItems)
    if (!Array.isArray(cidrs)) {
      checks.push(cidrs)
      return { checks }
    }
    allowedCidrs = cidrs
  }

  progress(`Finding the newest stable ${constructPackage} on npm.`)
  const construct = await newestConstruct()
  checks.push(construct.check)
  if (!construct.version) return { checks }

  const config: AwsAppConfig = {
    stackName,
    region,
    ...(profile ? { profile } : {}),
    domain,
    adminEmail,
    size,
    ...(zone.found
      ? { hostedZoneId: zone.found.id, hostedZoneName: zone.found.name }
      : {}),
    ...(certificateArn ? { certificateArn } : {}),
    ...(network ? { network } : {}),
    ...(allowedCidrs ? { allowedCidrs } : {}),
  }
  mkdirSync(join(dir, "bin"), { recursive: true })
  writeAppConfig(dir, config)
  writeFileSync(join(dir, "bin", "app.ts"), appTs)
  writeFileSync(join(dir, "cdk.json"), cdkJson)
  writeFileSync(
    join(dir, "package.json"),
    packageJson(construct.version, construct.dependencies),
  )
  checks.push({
    id: "app.files",
    status: "pass",
    detail: `Wrote ${appConfigFile}, bin/app.ts, cdk.json and package.json in ${dir}`,
  })
  const output = { checks, dir, config }

  // No lifecycle scripts: a package of the tree must not run code with the
  // AWS credentials of this shell. The app needs no install script.
  const installArgs = ["install", "--ignore-scripts", "--no-audit", "--no-fund"]
  progress("Running npm install.")
  const install = await runProcess("npm", installArgs, dir)
  checks.push(
    install.code === 0
      ? { id: "npm.install", status: "pass", detail: "npm install ended" }
      : {
          id: "npm.install",
          status: "fail",
          detail: `npm install failed (exit ${install.code}):\n${install.tail}`,
          fix: {
            command: `cd ${shellQuote(dir)} && npm ${installArgs.join(" ")}`,
          },
        },
  )
  if (install.code !== 0) return output

  if (!zone.found && !certificateArn) {
    checks.push({
      id: "cdk.synth",
      status: "skip",
      detail:
        "Not run: with external DNS, the stack needs a certificate, and there is none yet. ctxpipe aws deploy requests it first; cdk deploy then makes the template.",
    })
    return output
  }

  progress("Running cdk synth.")
  const synth = await runProcess(
    "npx",
    [
      "--no",
      "--",
      "cdk",
      "synth",
      "--quiet",
      ...(profile ? ["--profile", profile] : []),
    ],
    dir,
  )
  checks.push(
    synth.code === 0
      ? {
          id: "cdk.synth",
          status: "pass",
          detail: `cdk synth wrote the template of the stack ${stackName} to ${join(dir, "cdk.out")}`,
        }
      : {
          id: "cdk.synth",
          status: "fail",
          detail: `cdk synth failed (exit ${synth.code}):\n${synth.tail}`,
        },
  )
  return output
}

// A POSIX shell word for a fix command that an agent runs.
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

interface HostedZone {
  id: string
  name: string
}

// The public hosted zone whose name is the longest suffix of the domain.
export async function findHostedZone(
  domain: string,
  profile: string | undefined,
): Promise<{ check: CheckResult; found?: HostedZone }> {
  // Route 53 is a global service; its API is in us-east-1. The credentials
  // of the profile, as doctor uses them.
  const client = new Route53Client({
    region: "us-east-1",
    credentials: fromNodeProviderChain({ profile }),
  })
  const zones: HostedZone[] = []
  try {
    for await (const page of paginateListHostedZones({ client }, {}))
      for (const zone of page.HostedZones ?? [])
        if (!zone.Config?.PrivateZone && zone.Id && zone.Name)
          zones.push({
            id: zone.Id.replace(/^\/hostedzone\//, ""),
            name: zone.Name.toLowerCase().replace(/\.$/, ""),
          })
  } catch (err) {
    return {
      check: awsErrorCheck(
        err,
        profile,
        "dns.zone",
        "Route 53 ListHostedZones",
      ),
    }
  }
  const matches = zones
    .filter((z) => domain === z.name || domain.endsWith(`.${z.name}`))
    .sort((a, b) => b.name.length - a.name.length)
  const best = matches[0]
  if (!best)
    return {
      check: {
        id: "dns.zone",
        status: "skip",
        detail: `External DNS: no public Route 53 hosted zone of this account holds ${domain}, so the DNS admin adds its records.`,
      },
    }
  const twins = matches.filter((z) => z.name === best.name)
  if (twins.length > 1)
    return {
      check: {
        id: "dns.zone",
        status: "fail",
        detail: `More than one public hosted zone has the name ${best.name}: ${twins.map((z) => z.id).join(", ")}`,
        fix: {
          say: `Delete the public hosted zone ${best.name} that the registrar does not delegate to, then run init again.`,
        },
      },
    }
  return {
    check: {
      id: "dns.zone",
      status: "pass",
      detail: `The public hosted zone ${best.name} (${best.id}) holds ${domain}`,
    },
    found: best,
  }
}

/** True when a name of a certificate covers the domain: the same name, or a wildcard of its parent. */
export function covers(names: string[], domain: string): boolean {
  const parent = domain.slice(domain.indexOf(".") + 1)
  return names
    .map((name) => normalizeName(name))
    .some((name) => name === domain || name === `*.${parent}`)
}

/**
 * The ACM certificate of the region that covers the domain: an issued one
 * first, else one that waits for its validation record.
 */
export async function findCertificate(
  aws: {
    region: string
    credentials: ReturnType<typeof fromNodeProviderChain>
  },
  domain: string,
): Promise<{ arn: string; status: string } | undefined> {
  const client = new ACMClient(aws)
  const found: { arn: string; status: string }[] = []
  for await (const page of paginateListCertificates(
    { client },
    { CertificateStatuses: ["ISSUED", "PENDING_VALIDATION"] },
  ))
    for (const summary of page.CertificateSummaryList ?? []) {
      if (!summary.CertificateArn || !summary.Status) continue
      let names = [
        summary.DomainName ?? "",
        ...(summary.SubjectAlternativeNameSummaries ?? []),
      ]
      if (summary.HasAdditionalSubjectAlternativeNames) {
        const { Certificate } = await client.send(
          new DescribeCertificateCommand({
            CertificateArn: summary.CertificateArn,
          }),
        )
        names = Certificate?.SubjectAlternativeNames ?? names
      }
      if (covers(names, domain))
        found.push({ arn: summary.CertificateArn, status: summary.Status })
    }
  return found.find((c) => c.status === "ISSUED") ?? found[0]
}

const credentialErrors = new Set([
  "CredentialsProviderError",
  "ExpiredToken",
  "ExpiredTokenException",
  "InvalidClientTokenId",
  "UnrecognizedClientException",
  "TokenProviderError",
])

/** The check of an AWS error of init: a sign-in for an expired or missing credential, else a failure of the read. */
function awsErrorCheck(
  err: unknown,
  profile: string | undefined,
  id: string,
  read: string,
): CheckResult {
  const name = err instanceof Error ? err.name : "Error"
  const message = err instanceof Error ? err.message : String(err)
  if (credentialErrors.has(name))
    return {
      id: "aws.credentials",
      status: "needs_person",
      detail: `No valid AWS credentials${profile ? ` for the profile ${profile}` : ""}: ${message}`,
      fix: {
        ...(profile ? { command: `aws sso login --profile ${profile}` } : {}),
        say: "Sign in to AWS in a terminal of your own (aws sso login, or aws configure for an access key), then tell me when you are done. Do not type a key in a command that I run.",
        wait: "Minutes",
      },
    }
  return {
    id,
    status: "fail",
    detail: `${read} failed: ${name}: ${message}`,
    fix: {
      say: "Use AWS credentials that can make the read calls of ctxpipe aws init (Route 53, ACM and EC2).",
    },
  }
}

/** The published IP ranges of Cloudflare, for an origin that admits only Cloudflare. */
const cloudflareRanges = "https://api.cloudflare.com/client/v4/ips"

/**
 * The CIDRs of --allowed-cidrs, with the word `cloudflare` replaced by the
 * IPv4 ranges of Cloudflare. The load balancer has IPv4 addresses only, so
 * Cloudflare connects to it over IPv4.
 */
async function expandCidrs(items: string[]): Promise<string[] | CheckResult> {
  const cidrs = items.filter((item) => item !== "cloudflare")
  if (cidrs.length === items.length) return [...new Set(cidrs)]
  try {
    const response = await fetch(cloudflareRanges, {
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const body = (await response.json()) as {
      result?: { ipv4_cidrs?: string[] }
    }
    const ranges = body.result?.ipv4_cidrs ?? []
    if (ranges.length === 0 || !ranges.every(isIpv4Cidr))
      throw new Error("the answer has no list of CIDRs")
    return [...new Set([...ranges, ...cidrs])]
  } catch (err) {
    return {
      id: "network.cidrs",
      status: "fail",
      detail: `Could not read the Cloudflare IP ranges from ${cloudflareRanges}: ${(err as Error).message}`,
      fix: {
        say: "Run init again in a minute, or give the IPv4 CIDRs of https://www.cloudflare.com/ips/ to --allowed-cidrs.",
      },
    }
  }
}

async function newestConstruct(): Promise<{
  check: CheckResult
  version?: string
  dependencies: Record<string, string>
}> {
  // npx and npm scripts set npm_config_registry, so a mirror works too.
  const registry = (
    process.env.npm_config_registry ?? "https://registry.npmjs.org/"
  ).replace(/\/?$/, "/")
  const url = `${registry}${constructPackage.replace("/", "%2f")}`
  let document: {
    "dist-tags"?: Record<string, string>
    versions?: Record<string, { dependencies?: Record<string, string> }>
  }
  try {
    const response = await fetch(url, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    document = (await response.json()) as typeof document
  } catch (err) {
    return {
      check: {
        id: "construct.version",
        status: "fail",
        detail: `Could not read ${constructPackage} from ${url}: ${(err as Error).message}`,
      },
      dependencies: {},
    }
  }
  const version = document["dist-tags"]?.latest ?? ""
  const dependencies = document.versions?.[version]?.dependencies ?? {}
  if (Number(version.split(".")[0]) < firstConstructMajor || !version)
    return {
      check: {
        id: "construct.version",
        status: "fail",
        detail: `The newest stable ${constructPackage} on npm is ${version || "not known"}; ctxpipe aws init needs ${firstConstructMajor}.0.0 or later`,
        fix: {
          say: `Wait for the release of ${constructPackage} ${firstConstructMajor}.0.0, or follow the AWS page of the docs to write the CDK app by hand.`,
          url: "https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws",
        },
      },
      dependencies,
    }
  return {
    check: {
      id: "construct.version",
      status: "pass",
      detail: `${constructPackage} ${version} (npm latest), pinned exactly`,
    },
    version,
    dependencies,
  }
}
