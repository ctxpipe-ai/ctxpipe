#!/usr/bin/env npx tsx
/**
 * The release test of `@ctxpipe/aws-cdk` (CTX-1746). It installs from npm, as
 * a self-hoster does:
 *
 *  1. deploy the `--from` version (default: npm `latest`) with this example app;
 *  2. seed it: a user, the organization, an API key, and one repository;
 *  3. upgrade the same stack to the `--to` version (default: npm `canary`);
 *  4. check that the stateful resources and the seed are still there, run the
 *     smoke, make a Workspace of the public fixture, wait for its hydrate and
 *     its knowledge projection, ask the fixed retrieval questions over MCP,
 *     sign up a second user, and run one chat turn;
 *  5. always tear down, then sweep the account for leftovers of the run.
 *
 * It writes a JSON report (`--report`) and exits 1 when a step fails, when a
 * step did not run, or with `--keep`.
 *
 * With `--domain` (for example `selfhost-test.ctxpipe.dev`), the run deploys
 * as a customer with a VPC and DNS at Cloudflare does (ADR-076 decision
 * 7.3), and takes no zone flags: a network stack of its own (a VPC with one
 * NAT gateway) holds the stack; the load balancer admits only the Cloudflare
 * IPv4 ranges; the harness requests the certificate and writes the records
 * of the output `DnsRecords` through the Cloudflare API (token: keychain
 * item `CLOUDFLARE_TOKEN_ITEM`, `lib/release/cloudflare-dns.ts`). The name
 * is behind Cloudflare Access: the run passes it through the WARP client of
 * the agent host. Both versions must have the props of 4.0.0. With
 * `--record-verify`, the first deploy records the answers of `ctxpipe aws
 * verify` for its tests, before the records exist and after the deploy.
 *
 * Usage:
 *   AWS_PROFILE=… pnpm --filter @ctxpipe/aws-cdk-self-host release-test -- \
 *     --account-id 1… --zone-id Z… --zone-name selfhost-test.example.com \
 *     --inbox-command "factory inbox wait" --email-domain agents.example.com \
 *     [--domain selfhost-test.ctxpipe.dev --record-verify] [--from latest] [--to canary] [--size small] [--require-checkout-match] [--keep] [--report out.json]
 *
 * The install runs its models on Bedrock through the task role. Only the
 * decisions of the knowledge plane go to OpenRouter, with the key of the
 * keychain item `DECISION_KEY_ITEM` (`lib/release/decision-key.ts`). The inbox command reads the mail
 * of `agent+<tag>@<email domain>` (see `lib/release/inbox.ts`).
 */
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ACMClient } from "@aws-sdk/client-acm"
import { CloudFormationClient } from "@aws-sdk/client-cloudformation"
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs"
import { EC2Client } from "@aws-sdk/client-ec2"
import { EFSClient } from "@aws-sdk/client-efs"
import { NeptuneClient } from "@aws-sdk/client-neptune"
import { RDSClient } from "@aws-sdk/client-rds"
import { Route53Client } from "@aws-sdk/client-route-53"
import { S3Client } from "@aws-sdk/client-s3"
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager"
import { SESv2Client } from "@aws-sdk/client-sesv2"
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts"
import { type DeployFailure, deployFailure } from "ctxpipe/aws/deploy-failure"

import { clientConfig } from "./lib/aws"
import {
  deploy,
  installedImageTag,
  makeApp,
  sourceChanges,
  upgradeApp,
} from "./lib/release/app"
import {
  deleteCertificate,
  requestCertificate,
  validationRecord,
  waitForIssued,
} from "./lib/release/certificate"
import {
  type CloudflareDns,
  cloudflareDns,
  cloudflareToken,
} from "./lib/release/cloudflare-dns"
import {
  createDecisionKeySecret,
  deleteDecisionKeySecret,
} from "./lib/release/decision-key"
import { lostResources } from "./lib/release/declared-removals"
import { stackDnsRecords, waitForDkim } from "./lib/release/external-dns"
import { commandInbox, deleteAddress, verifyAddress } from "./lib/release/inbox"
import { type BackendStart, backendStarts } from "./lib/release/listen"
import {
  type Repository,
  Session,
  type Workspace,
  callTool,
  chatTurn,
  mcpCall,
} from "./lib/release/product"
import { deleteRecordsUnder, sweep } from "./lib/release/sweep"
import { runSmoke, waitForStatus } from "./lib/smoke"
import { stackInventory } from "./lib/stack"

const repoRoot = join(__dirname, "..", "..", "..")

// The fixture: the public `.ai/memory` folder of this repository and its
// questions (apps/backend/evals/knowledge). Each question names the files
// that answer it; a hit on one of them in the first 10 passes. The dataset
// pins a commit of the folder, but a Workspace takes no ref (`POST
// /workspaces` has `gitUrl` and `rootPath` only), so the Workspace reads the
// default branch.
const dataset = JSON.parse(
  readFileSync(
    join(
      repoRoot,
      "apps/backend/evals/knowledge/fixtures/ctxpipe-memory.dataset.json",
    ),
    "utf8",
  ),
) as {
  corpora: { contextRepo: { url: string; root: string } }[]
  questions: { id: string; text: string; gold: string[] }[]
}
const fixture = dataset.corpora[0]?.contextRepo
// Not `memory-mcp` or `agent-memory`: the folder holds 86 research notes on
// memory MCP servers, which answer those questions too, so a top 10 of them
// is not a wrong answer. A question with one answer in the folder proves the
// retrieval.
const questions = [
  "orm-dist-tag",
  "lint-format-tools",
  "projection-hydrate",
  "local-dev-infra",
].map((id) => {
  const question = dataset.questions.find((q) => q.id === id)
  if (!question || question.gold.length === 0)
    throw new Error(`No fixture question ${id}.`)
  return question
})
// 3.2.0 ingests a repository with the model; the smallest public repository
// keeps that cheap. Its only file is a README.
const legacyRepository = "https://github.com/octocat/Hello-World"

type Options = {
  accountId: string
  from: string
  to: string
  /** A Route 53 zone of the account; or `domain`, whose DNS is at Cloudflare. */
  zone?: { id: string; name: string }
  domain?: string
  recordVerify: boolean
  inboxCommand: string
  emailDomain: string
  size: string
  requireCheckoutMatch: boolean
  keep: boolean
  report: string
  region: string
}

function parseOptions(argv: string[]): Options {
  // A flag, else its environment variable (the host of the check sets them), else the default.
  const value = (
    flag: string,
    variable?: string,
    fallback?: string,
  ): string => {
    const i = argv.indexOf(flag)
    const found = i >= 0 ? argv[i + 1] : undefined
    if (found !== undefined && !found.startsWith("--")) return found
    const fromEnv = variable ? process.env[variable]?.trim() : undefined
    if (fromEnv) return fromEnv
    if (fallback !== undefined) return fallback
    throw new Error(`Give ${flag}${variable ? ` or set ${variable}` : ""}.`)
  }
  const domain = argv.includes("--domain") ? value("--domain") : undefined
  return {
    accountId: value("--account-id", "SELFHOST_ACCOUNT_ID"),
    from: value("--from", undefined, "latest"),
    to: value("--to", undefined, "canary"),
    domain,
    zone: domain
      ? undefined
      : {
          id: value("--zone-id", "SELFHOST_ZONE_ID"),
          name: value("--zone-name", "SELFHOST_ZONE_NAME"),
        },
    recordVerify: argv.includes("--record-verify"),
    inboxCommand: value("--inbox-command", "SELFHOST_INBOX_COMMAND"),
    emailDomain: value("--email-domain", "SELFHOST_EMAIL_DOMAIN"),
    size: value("--size", undefined, "small"),
    requireCheckoutMatch: argv.includes("--require-checkout-match"),
    keep: argv.includes("--keep"),
    report: value(
      "--report",
      undefined,
      join(process.cwd(), "release-test-report.json"),
    ),
    region:
      process.env.AWS_REGION?.trim() ||
      process.env.AWS_DEFAULT_REGION?.trim() ||
      "us-east-1",
  }
}

type Phase = { name: string; ok: boolean; seconds: number; detail: string }

/** The facts of the report (`--report`); a step that did not run gives none. */
type Facts = {
  versions?: { from: string; to: string }
  size?: string
  models?: Record<string, string>
  candidate?: { imageTag: string; sourceChangesAgainstCheckout: string[] }
  seed?: { repository: string; tools: string[] }
  related?: { seed: string; results: string[] }
  chatAnswer?: string
  fromAurora?: { engineVersion: string; reason: string }
  /** For each failed deploy, read before the teardown; or the error of that read. */
  deployFailures?: (DeployFailure | { error: string })[]
  /** The backend tasks that the upgrade started: process start to listen. */
  upgradeBackendStarts?: BackendStart[] | { error: string }
  /** The data resources that the upgrade deleted as the release declares. */
  declaredRemovals?: string[]
  leftovers?: string[]
}

const npmVersion = (spec: string): string => {
  const out = spawnSync(
    "npm",
    ["view", `@ctxpipe/aws-cdk@${spec}`, "version"],
    {
      encoding: "utf8",
    },
  )
  const version = out.stdout
    .trim()
    .split("\n")
    .pop()
    ?.replace(/^.*'(.+)'$/, "$1")
  if (out.status !== 0 || !version)
    throw new Error(`npm has no @ctxpipe/aws-cdk@${spec}.`)
  return version
}

/** The Cloudflare zone of a name: its last two labels (`ctxpipe.dev`). */
const parentZone = (domain: string) => domain.split(".").slice(-2).join(".")

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Calls `probe` until it returns a value, or throws its last error at the timeout. */
async function until<T>(
  label: string,
  minutes: number,
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + minutes * 60_000
  let last = "no answer"
  for (;;) {
    try {
      const value = await probe()
      if (value !== undefined) return value
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    if (Date.now() > deadline)
      throw new Error(`${label}: not done in ${minutes} min (${last})`)
    console.log(`Waiting: ${label}… ${last.slice(0, 160)}`)
    await sleep(20_000)
  }
}

/**
 * The Bedrock models of the run, through the task role. The embedding model
 * is the default of each version. Only the decisions of the knowledge plane
 * go to OpenRouter. The OpenAI GPT-6 models are not available to the sandbox
 * account yet; when they are, set the chat tiers to `us.openai.gpt-6-luna`
 * and `modelVision` to `us.openai.gpt-6.1-terra` (the default of 4.x).
 */
const MODELS = {
  modelFast: "openai.gpt-oss-120b-1:0",
  modelMedium: "openai.gpt-oss-120b-1:0",
  modelHigh: "openai.gpt-oss-120b-1:0",
  modelVision: "us.amazon.nova-2-lite-v1:0",
}

/**
 * The Aurora engine version of a `--from` deploy, for a version whose pinned
 * minor AWS no longer offers for a new cluster. AWS upgrades such a minor in
 * place on an existing cluster, so a stack of that version runs a newer minor
 * today. The upgrade then sets the version that `--to` pins.
 */
const FROM_AURORA_ENGINE_VERSIONS: Record<string, string> = {
  // 3.2.0 pins 16.4.
  "3.2.0": "16.13",
}

async function main(): Promise<void> {
  const options = parseOptions(
    process.argv.slice(2).filter((arg) => arg !== "--"),
  )
  process.env.AWS_REGION = options.region
  process.env.CDK_DEFAULT_REGION = options.region

  const runId = `r${new Date().toISOString().slice(2, 16).replace(/[-T:]/g, "")}${randomBytes(2).toString("hex")}`
  const stackName = `CtxpipeRelease-${runId}`
  const networkStackName = `${stackName}-Network`
  const { zone } = options
  const domainName = zone ? `${runId}.${zone.name}` : (options.domain ?? "")
  const origin = `https://${domainName}`
  const orgSlug = "release-test"
  const tag = { key: "ctxpipe:release-test", value: runId }
  const owner = {
    name: "Release Owner",
    email: `agent+selfhost-${runId}-owner@${options.emailDomain}`,
    password: randomBytes(18).toString("base64url"),
  }
  const newcomer = {
    name: "Release Newcomer",
    email: `agent+selfhost-${runId}-new@${options.emailDomain}`,
    password: randomBytes(18).toString("base64url"),
  }
  const config = clientConfig(options.region)
  const secrets = new SecretsManagerClient(config)
  const ses = new SESv2Client(config)
  const cfn = new CloudFormationClient(config)
  const route53 = new Route53Client(config)
  const logs = new CloudWatchLogsClient(config)
  const acm = new ACMClient(config)
  const inbox = commandInbox(options.inboxCommand)
  const verifyPrefix = `${origin}/.auth/api/v1/auth/verify-email`

  const phases: Phase[] = []
  const facts: Facts = {}
  const startedAt = new Date()
  // The errors that a phase recorded; the outer catch records each other one.
  const recorded = new WeakSet<object>()
  // Set by a signal: each later step of the run throws at once, and only
  // the steps of the teardown run.
  let stopping = false
  const step = async <T>(name: string, body: () => Promise<T>): Promise<T> => {
    const start = Date.now()
    console.log(`\n== ${name}`)
    try {
      const result = await body()
      phases.push({
        name,
        ok: true,
        seconds: Math.round((Date.now() - start) / 1000),
        detail: "",
      })
      return result
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      phases.push({
        name,
        ok: false,
        seconds: Math.round((Date.now() - start) / 1000),
        detail,
      })
      console.error(`${name} failed: ${detail}`)
      if (error instanceof Error) recorded.add(error)
      throw error
    }
  }
  const phase = <T>(name: string, body: () => Promise<T>): Promise<T> =>
    step(name, async () => {
      if (stopping) throw new Error("The run stopped.")
      return body()
    })
  // A check after the upgrade that does not stop the run: its failure is a
  // finding, and the steps after it still run.
  const check = (name: string, body: () => Promise<void>) =>
    phase(name, body).catch(() => undefined)
  // A step of the teardown: it runs also after a signal, and the next one
  // runs after its failure.
  const cleanUp = (name: string, body: () => Promise<void>) =>
    step(name, body).catch(() => undefined)

  const fromVersion = npmVersion(options.from)
  const toVersion = npmVersion(options.to)
  facts.versions = { from: fromVersion, to: toVersion }
  facts.models = MODELS
  facts.size = options.size
  console.log(
    `Run ${runId}: ${fromVersion} → ${toVersion}, stack ${stackName}, ${origin}`,
  )
  const appDir = mkdtempSync(join(tmpdir(), "ctxpipe-release-"))
  const candidateDir = mkdtempSync(join(tmpdir(), "ctxpipe-candidate-"))
  let secretArn: string | undefined
  // External DNS: the Cloudflare records and the certificate of the run.
  let cloudflare: CloudflareDns | undefined
  let certificateArn: string | undefined
  let verifyRecorded = false
  // The answers of `ctxpipe aws verify` on this stack, for its tests.
  const recordVerify = (out: string) =>
    check(`record verify answers (${out})`, async () => {
      const profile = process.env.AWS_PROFILE?.trim()
      if (!profile) throw new Error("Set AWS_PROFILE: the recorder needs it.")
      const result = spawnSync(
        join(__dirname, "..", "node_modules", ".bin", "tsx"),
        [
          join(repoRoot, "packages/cli/test/aws/verify/record-answers.ts"),
          ...["--stack-name", stackName, "--region", options.region],
          ...["--profile", profile, "--domain", domainName],
          ...["--admin-email", owner.email, "--out", out],
        ],
        { cwd: join(__dirname, ".."), stdio: "inherit" },
      )
      if (result.status !== 0)
        throw new Error(`record-answers exit ${result.status}`)
    })
  // After a deploy with external DNS: the harness writes the records that
  // the stack asks for, as the DNS admin of a customer does, and waits for
  // SES to find the DKIM records (the stack sends mail from the domain).
  const writeStackRecords = async () => {
    if (!cloudflare) return
    const record = options.recordVerify && !verifyRecorded
    if (record) await recordVerify("recorded-external-dns-pending.json")
    const records = await stackDnsRecords(cfn, stackName, domainName)
    if (!records.some((r) => r.name === domainName))
      throw new Error(`The output DnsRecords has no record of ${domainName}.`)
    await cloudflare.write(records, `ctxpipe release test ${runId}`)
    await waitForDkim(ses, domainName)
    return record
  }
  // True only when the last step after the upgrade ran.
  let completed = false
  const deployAndWait = async (context: Record<string, string>) => {
    try {
      deploy(appDir, context, { [tag.key]: tag.value })
      const record = await writeStackRecords()
      await waitForStatus({
        baseUrl: origin,
        timeoutMs: 20 * 60_000,
        pollMs: 15_000,
        log: console.log,
      })
      if (record) {
        verifyRecorded = true
        await recordVerify("recorded-external-dns.json")
      }
    } catch (error) {
      // The teardown deletes the evidence: read it first.
      const failure = await deployFailure(config, stackName).catch(
        (readError: unknown) => ({
          error:
            readError instanceof Error ? readError.message : String(readError),
        }),
      )
      facts.deployFailures = [...(facts.deployFailures ?? []), failure]
      throw error
    }
  }

  // The teardown, the sweep and the report, once: at the end of the run, or
  // when a signal stops it (the limit of the check, or Ctrl-C).
  let finishing: Promise<void> | undefined
  const finish = () =>
    (finishing ??= (async () => {
      if (options.keep)
        console.log(
          `\nKeeping the stack (--keep): teardown -c stackName=${stackName}`,
        )
      else {
        await cleanUp("teardown", async () => {
          const result = spawnSync(
            "npx",
            ["tsx", "scripts/teardown.ts", "-c", `stackName=${stackName}`],
            { cwd: join(__dirname, ".."), stdio: "inherit" },
          )
          if (result.status !== 0)
            throw new Error(`teardown exit ${result.status}`)
        })
        if (zone)
          // The stack delete keeps the DNS validation records of its
          // certificate. Each record under the run's domain is of the run.
          await cleanUp("delete run DNS records", () =>
            deleteRecordsUnder(route53, zone.id, domainName),
          )
        else {
          // After the app stack: it uses the exports of the network stack.
          await cleanUp("teardown network stack", async () => {
            const result = spawnSync(
              "npx",
              [
                "tsx",
                "scripts/teardown.ts",
                "-c",
                `stackName=${networkStackName}`,
              ],
              { cwd: join(__dirname, ".."), stdio: "inherit" },
            )
            if (result.status !== 0)
              throw new Error(`teardown exit ${result.status}`)
          })
          await cleanUp("delete run certificate", async () => {
            if (certificateArn) await deleteCertificate(acm, certificateArn)
          })
          // Each record at the domain or below it is of the run.
          await cleanUp("delete run Cloudflare records", async () => {
            if (cloudflare)
              console.log(
                `Deleted: ${(await cloudflare.deleteUnder(domainName)).join(", ") || "(none)"}`,
              )
          })
        }
        await cleanUp("delete run secrets and identities", async () => {
          if (secretArn) await deleteDecisionKeySecret(secrets, secretArn)
          for (const address of [owner.email, newcomer.email])
            await deleteAddress(ses, address)
        })
        await cleanUp("leftover sweep", async () => {
          const clients = {
            cfn,
            logs,
            ec2: new EC2Client(config),
            efs: new EFSClient(config),
            rds: new RDSClient(config),
            neptune: new NeptuneClient(config),
            s3: new S3Client(config),
            secrets,
            ses,
            route53,
            acm,
          }
          const target = {
            tag,
            inventory: await stackInventory(cfn, stackName),
            otherStacks: zone ? [] : [networkStackName],
            // The stack makes the SES identity of its hosted zone
            // (`ses.Identity.publicHostedZone` in the secrets construct),
            // else of its domain.
            identities: [owner.email, newcomer.email, zone?.name ?? domainName],
            dns: zone
              ? { zoneId: zone.id }
              : {
                  cloudflare:
                    cloudflare ??
                    cloudflareDns(cloudflareToken(), parentZone(domainName)),
                },
            domain: domainName,
          }
          // A delete can still be in progress (a final snapshot, an ENI):
          // sweep again until nothing is left, for at most 20 minutes.
          let left = await sweep(clients, target)
          const deadline = Date.now() + 20 * 60_000
          while (left.length > 0 && Date.now() < deadline) {
            console.log(`Still deleting: ${left.join("; ")}`)
            await sleep(60_000)
            left = await sweep(clients, target)
          }
          facts.leftovers = left
          if (left.length > 0)
            throw new Error(`Left in the account: ${left.join("; ")}`)
        })
      }
      const report = {
        runId,
        stackName,
        region: options.region,
        // The cost: the sandbox account runs only release tests, so its Cost
        // Explorer cost from startedAt to endedAt is the cost of the run.
        startedAt: startedAt.toISOString(),
        endedAt: new Date().toISOString(),
        minutes: Math.round((Date.now() - startedAt.getTime()) / 60_000),
        ok: completed && !options.keep && phases.every((p) => p.ok),
        phases,
        ...facts,
      }
      writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`)
      console.log(`\nReport: ${options.report}`)
      for (const p of phases)
        console.log(
          `${p.ok ? "PASS" : "FAIL"} ${p.name} (${p.seconds} s)${p.detail ? `: ${p.detail}` : ""}`,
        )
      process.exitCode = report.ok ? 0 : 1
      for (const dir of [appDir, candidateDir])
        rmSync(dir, { recursive: true, force: true })
    })())
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      stopping = true
      phases.push({
        name: `stopped by ${signal}`,
        ok: false,
        seconds: 0,
        detail: "The run stopped before its end.",
      })
      void finish().finally(() => process.exit(1))
    })

  try {
    await phase("sandbox account", async () => {
      const { Account } = await new STSClient(config).send(
        new GetCallerIdentityCommand({}),
      )
      if (Account !== options.accountId)
        throw new Error(
          "The AWS credentials are not of the account in --account-id; the run spends nothing.",
        )
    })
    if (!zone) {
      await phase("cloudflare records", async () => {
        cloudflare = cloudflareDns(cloudflareToken(), parentZone(domainName))
        // One run at a time on the name: a record there is of another run.
        const there = await cloudflare.recordsUnder(domainName)
        if (there.length > 0) {
          const names = there.map((r) => `${r.name} ${r.type}`).join(", ")
          cloudflare = undefined
          throw new Error(
            `Records of another run are at ${domainName}: ${names}. Wait for that run, or tear it down.`,
          )
        }
      })
    }
    // Before any spend: the candidate must be the code of the checkout.
    await phase(`candidate ${toVersion}`, async () => {
      makeApp(candidateDir, toVersion)
      const sha = installedImageTag(candidateDir)
      const changes = sourceChanges(repoRoot, sha)
      facts.candidate = { imageTag: sha, sourceChangesAgainstCheckout: changes }
      if (options.requireCheckoutMatch && changes.length > 0)
        throw new Error(
          `The candidate (${sha.slice(0, 9)}) is not the code of this checkout: ${changes.join(", ")}`,
        )
    })
    secretArn = await phase("decision-key-secret", () =>
      createDecisionKeySecret(
        secrets,
        `ctxpipe-release-test/${runId}/decision-api-key`,
        tag,
      ),
    )
    await phase("verify-test-addresses", async () => {
      for (const address of [owner.email, newcomer.email])
        await verifyAddress(ses, inbox, address, options.region)
    })

    const dnsContext = zone
      ? { hostedZoneId: zone.id, hostedZoneName: zone.name }
      : await phase("certificate", async () => {
          if (!cloudflare) throw new Error("No Cloudflare records.")
          const ranges = await cloudflare.ipv4Ranges()
          certificateArn = await requestCertificate(acm, domainName, tag)
          await cloudflare.write(
            [await validationRecord(acm, certificateArn)],
            `ctxpipe release test ${runId}`,
          )
          await waitForIssued(acm, certificateArn)
          return {
            certificateArn,
            newNetwork: "1",
            allowedCidrs: ranges.join(","),
          }
        })
    const context = {
      stackName,
      orgSlug,
      domainName,
      ...dnsContext,
      size: options.size,
      ...MODELS,
      decisionProvider: "openrouter",
      decisionApiKeySecretArn: secretArn ?? "",
    }

    await phase(`deploy ${fromVersion}`, async () => {
      makeApp(appDir, fromVersion)
      const auroraEngineVersion = FROM_AURORA_ENGINE_VERSIONS[fromVersion]
      if (auroraEngineVersion)
        facts.fromAurora = {
          engineVersion: auroraEngineVersion,
          reason: `${fromVersion} pins an Aurora minor that AWS no longer offers for a new cluster.`,
        }
      await deployAndWait(
        auroraEngineVersion ? { ...context, auroraEngineVersion } : context,
      )
    })

    const ownerSession = new Session(origin)
    const signInOwner = async (session: Session) => {
      if (
        (await session.signIn(owner.email, owner.password)) === "unverified"
      ) {
        await session.openLink(
          await inbox.waitForLink(owner.email, verifyPrefix, 300),
        )
        if ((await session.signIn(owner.email, owner.password)) !== "ok")
          throw new Error(
            "The owner cannot sign in after the verification link.",
          )
      }
    }
    const seed = await phase(`seed ${fromVersion}`, async () => {
      await ownerSession.signUp(owner)
      if (!ownerSession.signedIn) await signInOwner(ownerSession)
      const org = await ownerSession.createOrganization("Release test", orgSlug)
      const apiKey = await ownerSession.createApiKey("release-seed", org.id)
      // 3.2.0 has repositories and no Workspaces; a later version has both.
      const created = await ownerSession.json<Repository>(
        "POST",
        `/${orgSlug}/api/v1/repositories`,
        { gitUrl: legacyRepository, name: "hello-world" },
      )
      const repository = await until(
        "the seed repository indexes",
        30,
        async () => {
          const { items } = await ownerSession.json<{ items: Repository[] }>(
            "GET",
            `/${orgSlug}/api/v1/repositories`,
          )
          const row = items.find((item) => item.id === created.id)
          if (row?.indexingStatus === "failed")
            throw new Error(`indexing failed: ${row.indexingError}`)
          return row &&
            ["ready", "complete_with_issues"].includes(row.indexingStatus)
            ? row
            : undefined
        },
      )
      const tools = (await mcpCall(
        origin,
        apiKey,
        "tools/list",
        {},
        `?orgSlug=${orgSlug}`,
      )) as {
        tools: { name: string }[]
      }
      facts.seed = {
        repository: repository.indexingStatus,
        tools: tools.tools.map((tool) => tool.name),
      }
      return { org, apiKey, repositoryId: created.id }
    })

    const upgrade = await phase(`upgrade to ${toVersion}`, async () => {
      // Only the live resources: a resource that the upgrade replaced or
      // deleted then has no id in the inventory after it.
      const inventory = await stackInventory(cfn, stackName, { history: false })
      upgradeApp(appDir, toVersion)
      const since = new Date()
      try {
        await deployAndWait(context)
      } finally {
        facts.upgradeBackendStarts = await backendStarts(
          { cfn, logs },
          stackName,
          since,
        ).catch((error: unknown) => ({
          error: error instanceof Error ? error.message : String(error),
        }))
      }
      return { inventory, since }
    })
    const before = upgrade.inventory

    await check("stateful resources kept", async () => {
      const after = await stackInventory(cfn, stackName, { history: false })
      const lost = (
        [
          "rdsClusterIds",
          "neptuneClusterIds",
          "efsIds",
          "volumeIds",
          "bucketNames",
        ] as const
      ).flatMap((field) =>
        before[field]
          .filter((id) => !after[field].includes(id))
          .map((id) => ({ field, id })),
      )
      // A release can declare the delete of a resource that holds data, with
      // the same list as the upgrade-safety test of the package.
      const declared = (
        JSON.parse(
          readFileSync(
            join(repoRoot, "packages/aws-cdk/src/upgrade-exceptions.json"),
            "utf8",
          ),
        ) as { findings: Record<string, string> }
      ).findings
      const { declared: removed, undeclared } = await lostResources(
        { cfn, rds: new RDSClient(config), ec2: new EC2Client(config) },
        stackName,
        lost,
        declared,
        upgrade.since,
      )
      facts.declaredRemovals = removed
      if (undeclared.length > 0)
        throw new Error(
          `The upgrade replaced or deleted: ${undeclared.join("; ")}`,
        )
    })

    const session = new Session(origin)
    await check("seed kept", async () => {
      await signInOwner(session)
      const orgs = await session.organizations()
      if (!orgs.some((org) => org.slug === orgSlug))
        throw new Error("The organization is gone.")
      const { items } = await session.json<{ items: Repository[] }>(
        "GET",
        `/${orgSlug}/api/v1/repositories`,
      )
      if (!items.some((item) => item.id === seed.repositoryId))
        throw new Error("The seed repository is gone.")
    })
    await check("seed API key works on MCP", async () => {
      await callTool(origin, seed.apiKey, "list_workspaces", {})
    })

    const apiKey = await phase("new API key", () =>
      session.createApiKey("release-test", seed.org.id),
    )
    await check("smoke", async () => {
      const ok = await runSmoke({
        baseUrl: origin,
        apiKey,
        timeoutMs: 5 * 60_000,
        pollMs: 15_000,
        log: console.log,
      })
      if (!ok) throw new Error("A target check of the smoke failed.")
    })

    const workspace = await phase("workspace hydrate", async () => {
      if (!fixture) throw new Error("The dataset has no corpus.")
      await session.json<Workspace>("POST", `/${orgSlug}/api/v1/workspaces`, {
        gitUrl: fixture.url,
        rootPath: fixture.root,
        slug: "ctxpipe-memory",
        displayName: "ctxpipe memory",
      })
      return until("the Workspace hydrates", 30, async () => {
        const ws = await session.json<Workspace>(
          "GET",
          `/${orgSlug}/api/v1/workspaces/ctxpipe-memory`,
        )
        if (ws.hydrateStatus === "failed")
          throw new Error(`hydrate failed: ${ws.hydrateError}`)
        // A field that the response does not have fails the wait.
        return ws.hydrateStatus === "ready" &&
          typeof ws.desiredSha === "string" &&
          ws.activeProjectionSha === ws.desiredSha
          ? ws
          : undefined
      })
    })

    const branch = workspace.defaultBranch ?? "main"
    const firstQuestion = questions[0]?.text ?? "ADR"
    type Hits = {
      hits: { ref: string; served?: { sha?: string } }[]
      partial?: boolean
      partialReason?: string
    }
    const search = (query: string, limit: number) =>
      callTool<Hits>(origin, apiKey, "search_knowledge", {
        org: orgSlug,
        query,
        workspaces: [workspace.slug],
        // A named branch is served only by the knowledge plane.
        branch,
        limit,
      })
    // A check: a plane that is not ready fails each retrieval check with its
    // own reason, and the sign-up and the chat turn still run.
    await check("knowledge plane ready", async () => {
      await until("the knowledge projection of the Workspace", 30, async () =>
        (await search(firstQuestion, 1)).hits.length > 0 ? true : undefined,
      )
    })

    for (const question of questions)
      await check(`retrieval: ${question.id}`, async () => {
        const { hits, partial, partialReason } = await search(question.text, 10)
        if (partial) throw new Error(`The answer is partial: ${partialReason}`)
        const refs = hits.map((hit) => hit.ref)
        if (
          !refs.some((ref) => question.gold.some((gold) => ref.endsWith(gold)))
        )
          throw new Error(
            `No answer file in the first ${refs.length} hits: ${refs.join(", ")}`,
          )
      })

    await check("get_related from an answer", async () => {
      const seedRef = (await search(firstQuestion, 1)).hits[0]?.ref
      if (!seedRef) throw new Error("search_knowledge gave no seed.")
      const related = await callTool<{
        partial: boolean
        partialReason?: string
        results: { ref: string }[]
      }>(origin, apiKey, "get_related", {
        org: orgSlug,
        workspace: workspace.slug,
        branch,
        seeds: [seedRef],
      })
      if (related.partial !== false)
        throw new Error(
          `get_related is partial or has no partial field: ${related.partialReason}`,
        )
      if (related.results.length === 0)
        throw new Error(`get_related found nothing near ${seedRef}.`)
      facts.related = {
        seed: seedRef,
        results: related.results.map((r) => r.ref).slice(0, 5),
      }
    })

    await check("sign-up and sign-in of a new user", async () => {
      const fresh = new Session(origin)
      await fresh.signUp(newcomer)
      if (!fresh.signedIn)
        await fresh.openLink(
          await inbox.waitForLink(newcomer.email, verifyPrefix, 300),
        )
      const again = new Session(origin)
      if ((await again.signIn(newcomer.email, newcomer.password)) !== "ok")
        throw new Error("The new user cannot sign in.")
    })

    await check("chat turn", async () => {
      const answer = await chatTurn(
        session,
        orgSlug,
        workspace.id,
        "In one sentence: which dist-tag of Drizzle ORM does the backend use?",
      )
      facts.chatAnswer = answer.slice(0, 300)
    })
    completed = true
  } catch (error) {
    // A phase recorded its own failure; record each other error. The
    // teardown still runs.
    if (!(error instanceof Error && recorded.has(error)))
      phases.push({
        name: "outside a phase",
        ok: false,
        seconds: 0,
        detail: error instanceof Error ? error.message : String(error),
      })
  } finally {
    await finish()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
