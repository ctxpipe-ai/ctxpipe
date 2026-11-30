// `ctxpipe aws init` (ADR-076 decision 2.1): writes the CDK app of ctxpipe
// in a new folder, then runs `npm install` and `cdk synth`. Its only AWS
// calls are reads: the region of the profile and the Route 53 hosted zones.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

import {
  paginateListHostedZones,
  Route53Client,
} from "@aws-sdk/client-route-53"
import { fromNodeProviderChain } from "@aws-sdk/credential-providers"

import {
  type AppSize,
  appConfigFile,
  type AwsAppConfig,
  profileName,
  sizes,
} from "./app-config.js"
import { appTs, cdkJson, packageJson } from "./app-template.js"
import {
  type CheckResult,
  type CommandOutput,
  type Progress,
  requireFlags,
  UsageError,
} from "./result.js"

export interface InitFlags {
  domain?: string
  adminEmail?: string
  region?: string
  profile?: string
  size?: string
  stackName?: string
  dir?: string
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
  progress(`Region: ${region}. Finding the Route 53 hosted zone of ${domain}.`)

  const zone = await findHostedZone(domain, profile)
  checks.push(zone.check)
  if (!zone.found) return { checks }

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
    hostedZoneId: zone.found.id,
    hostedZoneName: zone.found.name,
  }
  mkdirSync(join(dir, "bin"), { recursive: true })
  writeFileSync(
    join(dir, appConfigFile),
    `${JSON.stringify(config, null, 2)}\n`,
  )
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
    return { check: awsErrorCheck(err, profile) }
  }
  const matches = zones
    .filter((z) => domain === z.name || domain.endsWith(`.${z.name}`))
    .sort((a, b) => b.name.length - a.name.length)
  const best = matches[0]
  if (!best)
    return {
      check: {
        id: "dns.zone",
        status: "needs_person",
        detail: `No public Route 53 hosted zone of this account holds ${domain}`,
        fix: {
          say: `Make a public Route 53 hosted zone for ${domain} (or for a parent domain) in this AWS account and delegate it, or choose a domain under a zone that is there.`,
          url: "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/CreatingHostedZone.html",
          wait: "Minutes to 48 hours (DNS)",
        },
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

const credentialErrors = new Set([
  "CredentialsProviderError",
  "ExpiredToken",
  "ExpiredTokenException",
  "InvalidClientTokenId",
  "UnrecognizedClientException",
  "TokenProviderError",
])

function awsErrorCheck(err: unknown, profile: string | undefined): CheckResult {
  const name = err instanceof Error ? err.name : "Error"
  const message = err instanceof Error ? err.message : String(err)
  if (credentialErrors.has(name))
    return {
      id: "aws.credentials",
      status: "needs_person",
      detail: `No valid AWS credentials${profile ? ` for the profile ${profile}` : ""}: ${message}`,
      fix: {
        ...(profile ? { command: `aws sso login --profile ${profile}` } : {}),
        say: "Sign in to AWS in this shell (aws sso login, or an access key), then run the command again.",
        wait: "Minutes",
      },
    }
  return {
    id: "dns.zone",
    status: "fail",
    detail: `Route 53 ListHostedZones failed: ${name}: ${message}`,
    fix: {
      say: "Use AWS credentials that can call route53:ListHostedZones.",
    },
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

// Runs a program in the app folder. Its output goes to stderr (progress);
// the last lines come back for the check detail.
function runProcess(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; tail: string }> {
  return new Promise((done) => {
    const lines: string[] = []
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    })
    const keep = (chunk: Buffer) => {
      process.stderr.write(chunk)
      lines.push(...chunk.toString("utf8").split("\n").filter(Boolean))
      lines.splice(0, Math.max(0, lines.length - 30))
    }
    child.stdout.on("data", keep)
    child.stderr.on("data", keep)
    child.on("error", (err) => done({ code: 127, tail: err.message }))
    child.on("close", (code) =>
      done({ code: code ?? 1, tail: lines.join("\n") }),
    )
  })
}
