import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { checkNode } from "../../../src/aws/doctor/checks/account.js"
import { runDoctor } from "../../../src/aws/doctor/index.js"
import type { DoctorFlags } from "../../../src/aws/doctor/settings.js"
import type { CheckResult } from "../../../src/aws/result.js"
import {
  awsHandlers,
  DOMAIN,
  GOOD_KEY,
  healthyWorld,
  NAME_SERVERS,
  REGION,
  type World,
  ZONE_ID,
  ZONE_NAME,
} from "./fake-aws.js"

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterAll(() => server.close())

let world: World
let home: string
let appDir: string

/** The `@ctxpipe/aws-cdk` of the app folder: a release with `deploymentNeeds`. */
const FAKE_CONSTRUCT = `
exports.deploymentNeeds = (props, target) => ({
  size: props.size,
  models: {
    provider: "bedrock",
    region: target.region,
    fast: "openai.gpt-oss-120b-1:0",
    medium: "openai.gpt-oss-120b-1:0",
    high: "openai.gpt-oss-120b-1:0",
    embedding: "us.cohere.embed-v4:0",
    vision: "us.amazon.nova-2-lite-v1:0",
    knowledgeEmbedding: "us.cohere.embed-v4:0",
    bedrockModelIds: ["openai.gpt-oss-120b-1:0", "us.cohere.embed-v4:0", "us.amazon.nova-2-lite-v1:0"],
  },
  decisionModel: { provider: props.decisionModel.provider },
  auroraPostgresVersion: "16.13",
  cdkBootstrapVersion: 6,
  quotas: [
    { serviceCode: "fargate", quotaCode: "L-3032A538", name: "Fargate On-Demand vCPU resource count", need: 12 },
    { serviceCode: "ec2", quotaCode: "L-1216C47A", name: "Running On-Demand Standard instances", need: 4 },
    { serviceCode: "vpc", quotaCode: "L-F678F1CE", name: "VPCs per Region", need: 1 },
    { serviceCode: "ec2", quotaCode: "L-0263D0A3", name: "EC2-VPC Elastic IPs", need: 1 },
  ],
  ses: { senderDomain: target.hostedZoneName, senderAddress: "ctxpipe-noreply@" + target.hostedZoneName },
  monthlyCostUsd: { total: 286 },
})
`

function writeApp(dir: string) {
  mkdirSync(join(dir, "node_modules/@ctxpipe/aws-cdk"), { recursive: true })
  writeFileSync(
    join(dir, "ctxpipe.aws.json"),
    JSON.stringify({
      stackName: "Ctxpipe",
      region: REGION,
      domain: DOMAIN,
      adminEmail: "admin@person.test",
      size: "small",
      hostedZoneId: ZONE_ID,
      hostedZoneName: ZONE_NAME,
    }),
  )
  writeFileSync(join(dir, "package.json"), '{"name":"app","private":true}')
  writeFileSync(
    join(dir, "node_modules/@ctxpipe/aws-cdk/package.json"),
    '{"name":"@ctxpipe/aws-cdk","version":"4.0.0","main":"index.js"}',
  )
  writeFileSync(
    join(dir, "node_modules/@ctxpipe/aws-cdk/index.js"),
    FAKE_CONSTRUCT,
  )
}

beforeEach(() => {
  world = healthyWorld()
  server.resetHandlers(...awsHandlers(world))
  home = mkdtempSync(join(tmpdir(), "ctxpipe-doctor-"))
  mkdirSync(join(home, ".aws"))
  writeFileSync(join(home, ".aws/config"), "")
  writeFileSync(join(home, ".aws/credentials"), "")
  appDir = join(home, "ctxpipe-aws")
  writeApp(appDir)
  vi.unstubAllEnvs()
  vi.stubEnv("HOME", home)
  vi.stubEnv("AWS_CONFIG_FILE", join(home, ".aws/config"))
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(home, ".aws/credentials"))
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAFAKE")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fake-secret")
  for (const name of [
    "AWS_SESSION_TOKEN",
    "AWS_CREDENTIAL_EXPIRATION",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "OPENROUTER_API_KEY",
  ])
    vi.stubEnv(name, undefined)
})

async function doctor(flags: DoctorFlags = { dir: appDir }) {
  return runDoctor(flags, () => {})
}

async function check(id: string, flags?: DoctorFlags): Promise<CheckResult> {
  const { checks } = await doctor(flags)
  const found = checks.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`No check ${id}`)
  return found
}

describe("ctxpipe aws doctor", () => {
  it("passes each check of the ADR table on a ready account, and only reads", async () => {
    const output = await doctor()
    expect(output.checks.map((c) => c.id)).toEqual([
      "node",
      "aws.credentials",
      "aws.region",
      "dns.zone",
      "dns.delegation",
      "dns.record",
      "cdk.bootstrap",
      "stack.state",
      "ses.identity",
      "ses.sandbox",
      "bedrock.models",
      "bedrock.quotas",
      "quotas.compute",
      "aurora.version",
      "decision.key",
    ])
    expect(output.checks.filter((c) => c.status !== "pass")).toEqual([])
    expect(output.monthlyCostUsd).toBe(286)
    // Doctor changes nothing: each AWS call is a read, or one small model call.
    const writes = world.calls.filter(
      (call) =>
        !/^(\w+:(Get|List|Describe)|bedrock:(converse|invoke) |dns:|openrouter:key)/.test(
          call,
        ),
    )
    expect(writes).toEqual([])
    expect(world.calls).toContain("bedrock:converse openai.gpt-oss-120b-1:0")
    expect(world.calls).toContain("bedrock:invoke us.cohere.embed-v4:0")
  })

  it("before init, runs only the checks that need no construct", async () => {
    const output = await doctor({ dir: join(home, "none"), domain: DOMAIN })
    const status = Object.fromEntries(
      output.checks.map((c) => [c.id, c.status]),
    )
    expect(status).toMatchObject({
      "dns.zone": "pass",
      "dns.delegation": "pass",
      "stack.state": "pass",
      "ses.sandbox": "pass",
      "decision.key": "pass",
      "cdk.bootstrap": "skip",
      "ses.identity": "skip",
      "bedrock.models": "skip",
      "bedrock.quotas": "skip",
      "quotas.compute": "skip",
      "aurora.version": "skip",
    })
    expect(world.calls.some((call) => call.startsWith("bedrock:"))).toBe(false)
  })

  describe("node", () => {
    it("fails on Node.js 20 with the install command", () => {
      const result = checkNode({ nodeVersion: "20.11.0", npmVersion: "10.2.0" })
      expect(result.status).toBe("fail")
      expect(result.fix?.command).toContain("22")
    })
    it("fails without npm", () => {
      expect(checkNode({ nodeVersion: "22.12.0" }).status).toBe("fail")
    })
  })

  it("uses the keys of --profile, not the keys in the environment, for each AWS call", async () => {
    // The environment holds the keys of ACCOUNT (beforeEach); the profile
    // holds the keys of another account.
    writeFileSync(
      join(home, ".aws/credentials"),
      "[sandbox]\naws_access_key_id = AKIASANDBOX\naws_secret_access_key = s\n",
    )
    const output = await doctor({
      dir: join(home, "none"),
      domain: DOMAIN,
      profile: "sandbox",
    })
    const credentials = output.checks.find((c) => c.id === "aws.credentials")
    expect(credentials?.detail).toContain("Account 444455556666")
    // The zone search of init signs with the keys of the profile too.
    expect(world.zoneListKeys).toEqual(["AKIASANDBOX"])
  })

  describe("aws.credentials", () => {
    it("needs a person to sign in with SSO when the token has expired, and skips the AWS checks", async () => {
      vi.stubEnv("AWS_ACCESS_KEY_ID", undefined)
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", undefined)
      writeFileSync(
        join(home, ".aws/config"),
        `[profile dev]\nsso_session = corp\nsso_account_id = 111122223333\nsso_role_name = Admin\nregion = ${REGION}\n\n[sso-session corp]\nsso_start_url = https://corp.awsapps.com/start\nsso_region = ${REGION}\n`,
      )
      const output = await doctor({ dir: appDir, profile: "dev" })
      const credentials = output.checks.find((c) => c.id === "aws.credentials")
      expect(credentials?.status).toBe("needs_person")
      expect(credentials?.fix?.command).toBe("aws sso login --profile dev")
      expect(
        output.checks.filter(
          (c) => !["node", "aws.credentials"].includes(c.id),
        ),
      ).toSatisfy((rest: CheckResult[]) =>
        rest.every((c) => c.status === "skip"),
      )
    })

    function ssoToken(minutesLeft: number, refreshable: boolean) {
      vi.stubEnv("AWS_ACCESS_KEY_ID", undefined)
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", undefined)
      writeFileSync(
        join(home, ".aws/config"),
        `[profile dev]\nsso_session = corp\nsso_account_id = 111122223333\nsso_role_name = Admin\nregion = ${REGION}\n\n[sso-session corp]\nsso_start_url = https://corp.awsapps.com/start\nsso_region = ${REGION}\n`,
      )
      mkdirSync(join(home, ".aws/sso/cache"), { recursive: true })
      writeFileSync(
        join(
          home,
          ".aws/sso/cache",
          `${createHash("sha1").update("corp").digest("hex")}.json`,
        ),
        JSON.stringify({
          startUrl: "https://corp.awsapps.com/start",
          region: REGION,
          accessToken: "fake-token",
          expiresAt: new Date(Date.now() + minutesLeft * 60_000).toISOString(),
          ...(refreshable
            ? {
                refreshToken: "fake-refresh",
                clientId: "c",
                clientSecret: "s",
                registrationExpiresAt: new Date(
                  Date.now() + 86_400_000,
                ).toISOString(),
              }
            : {}),
        }),
      )
      server.use(
        http.get(
          `https://portal.sso.${REGION}.amazonaws.com/federation/credentials`,
          () =>
            HttpResponse.json({
              roleCredentials: {
                accessKeyId: "ASIAFAKE",
                secretAccessKey: "s",
                sessionToken: "t",
                expiration: Date.now() + 60 * 60_000,
              },
            }),
        ),
      )
    }

    it("needs a person when the SSO sign-in ends before a deploy can end", async () => {
      ssoToken(20, false)
      const result = await check("aws.credentials", {
        dir: appDir,
        profile: "dev",
      })
      expect(result.status).toBe("needs_person")
      expect(result.fix?.say).toMatch(/ends in (19|20) minutes/)
      expect(result.fix?.command).toBe("aws sso login --profile dev")
    })

    it("warns when the SDK can renew the SSO token, because the session end is not known", async () => {
      ssoToken(20, true)
      expect(
        (await check("aws.credentials", { dir: appDir, profile: "dev" }))
          .status,
      ).toBe("warn")
    })

    it("passes with an SSO session of hours", async () => {
      ssoToken(8 * 60, false)
      const result = await check("aws.credentials", {
        dir: appDir,
        profile: "dev",
      })
      expect(result.status).toBe("pass")
      expect(result.detail).toContain("111122223333")
    })

    it("reads the SSO token of an explicit profile even when keys are in the environment", async () => {
      ssoToken(20, false)
      vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAFAKE")
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fake-secret")
      const result = await check("aws.credentials", {
        dir: appDir,
        profile: "dev",
      })
      expect(result.status).toBe("needs_person")
    })

    it("rejects a --profile that is not a profile name, with a usage error", async () => {
      await expect(
        doctor({ dir: appDir, profile: "x$(touch pwned)" }),
      ).rejects.toThrow(/--profile must be an AWS profile name/)
    })

    it("quotes a profile name from AWS_PROFILE in the sign-in command, so it cannot run as shell code", async () => {
      vi.stubEnv("AWS_ACCESS_KEY_ID", undefined)
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", undefined)
      vi.stubEnv("AWS_PROFILE", "x$(touch pwned)")
      const result = await check("aws.credentials", { dir: appDir })
      expect(result.fix?.command).toBe(
        "aws configure --profile 'x$(touch pwned)'",
      )
    })

    it("needs a person for environment keys that end in 10 minutes", async () => {
      vi.stubEnv("AWS_SESSION_TOKEN", "t")
      vi.stubEnv(
        "AWS_CREDENTIAL_EXPIRATION",
        new Date(Date.now() + 10 * 60_000).toISOString(),
      )
      expect((await check("aws.credentials")).status).toBe("needs_person")
    })
  })

  it("aws.region fails for a region with no Bedrock", async () => {
    world.regionServices = ["ses"]
    const result = await check("aws.region")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("bedrock")
  })

  describe("dns", () => {
    it("before init, dns.zone needs a person when no public zone holds the domain", async () => {
      world.zones = [
        { id: "ZPRIVATE", name: ZONE_NAME, private: true, nameServers: [] },
        { id: "ZOTHER", name: "other.test", nameServers: NAME_SERVERS },
      ]
      const output = await doctor({ dir: join(home, "none"), domain: DOMAIN })
      const zone = output.checks.find((c) => c.id === "dns.zone")
      expect(zone?.status).toBe("needs_person")
      expect(zone?.fix?.say).toContain(DOMAIN)
      expect(output.checks.find((c) => c.id === "dns.delegation")?.status).toBe(
        "skip",
      )
    })

    it("before init, dns.zone takes the public zone with the longest matching name", async () => {
      world.zones.push({
        id: "ZSUB",
        name: DOMAIN,
        nameServers: ["ns-9.awsdns-09.org"],
      })
      world.publicNs[DOMAIN] = ["ns-9.awsdns-09.org"]
      const result = await check("dns.zone", {
        dir: join(home, "none"),
        domain: DOMAIN,
      })
      expect(result.detail).toContain("ZSUB")
    })

    it("after init, dns checks use the zone of ctxpipe.aws.json, not a longer zone", async () => {
      world.zones.push({
        id: "ZSUB",
        name: DOMAIN,
        nameServers: ["ns-9.awsdns-09.org"],
      })
      world.publicNs[DOMAIN] = ["ns-9.awsdns-09.org"]
      // The stack writes into the configured zone, which is not delegated.
      world.publicNs[ZONE_NAME] = []
      const output = await doctor()
      const status = Object.fromEntries(output.checks.map((c) => [c.id, c]))
      expect(status["dns.zone"]?.detail).toContain(ZONE_ID)
      expect(status["dns.delegation"]?.status).toBe("needs_person")
    })

    it("after init, dns.zone needs a person when the configured zone is not in the account", async () => {
      world.zones = [
        { id: "ZOTHER", name: ZONE_NAME, nameServers: NAME_SERVERS },
      ]
      const result = await check("dns.zone")
      expect(result.status).toBe("needs_person")
      expect(result.detail).toContain(ZONE_ID)
    })

    it("after init, dns.zone fails when the configured zone is private", async () => {
      world.zones = [
        { id: ZONE_ID, name: ZONE_NAME, private: true, nameServers: [] },
      ]
      expect((await check("dns.zone")).status).toBe("fail")
    })

    it("dns.zone fails when the configured zone does not hold the domain", async () => {
      const result = await check("dns.zone", {
        dir: appDir,
        domain: "ctxpipe.other.test",
      })
      expect(result.status).toBe("fail")
    })

    it("dns.delegation needs a person, with the NS set, when public DNS has other name servers", async () => {
      world.publicNs[ZONE_NAME] = ["ns1.registrar.test", "ns2.registrar.test"]
      const result = await check("dns.delegation")
      expect(result.status).toBe("needs_person")
      for (const server of NAME_SERVERS)
        expect(result.fix?.say).toContain(server)
      expect(result.fix?.wait).toContain("48 hours")
    })

    it("dns.delegation needs a person when public DNS has no NS records", async () => {
      world.publicNs = {}
      expect((await check("dns.delegation")).status).toBe("needs_person")
    })

    it("dns.record fails when another owner has a record at the domain", async () => {
      world.records = [{ name: DOMAIN, type: "CNAME" }]
      const result = await check("dns.record")
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("CNAME")
    })

    it("dns.record passes when the records are of this stack", async () => {
      world.records = [
        { name: DOMAIN, type: "A" },
        { name: DOMAIN, type: "AAAA" },
      ]
      world.stack = {
        status: "UPDATE_COMPLETE",
        resources: [{ type: "AWS::Route53::RecordSet", physicalId: DOMAIN }],
      }
      expect((await check("dns.record")).status).toBe("pass")
    })
  })

  it("cdk.bootstrap warns, by deploy, when the region has no bootstrap", async () => {
    world.bootstrapVersion = undefined
    const result = await check("cdk.bootstrap")
    expect(result.status).toBe("warn")
    expect(result.fix?.byDeploy).toBe(true)
    expect(result.fix?.command).toBe(
      `npx cdk bootstrap aws://111122223333/${REGION}`,
    )
  })

  it("cdk.bootstrap names the profile of the run in its command", async () => {
    writeFileSync(
      join(home, ".aws/credentials"),
      "[sandbox]\naws_access_key_id = AKIAFAKE\naws_secret_access_key = s\n",
    )
    world.bootstrapVersion = undefined
    const result = await check("cdk.bootstrap", {
      dir: appDir,
      profile: "sandbox",
    })
    expect(result.fix?.command).toBe(
      `npx cdk bootstrap aws://111122223333/${REGION} --profile sandbox`,
    )
  })

  it("cdk.bootstrap warns, by deploy, for an old bootstrap version", async () => {
    world.bootstrapVersion = 5
    expect((await check("cdk.bootstrap")).status).toBe("warn")
  })

  describe("stack.state", () => {
    it("fails for ROLLBACK_COMPLETE with the delete command", async () => {
      world.stack = { status: "ROLLBACK_COMPLETE", resources: [] }
      const result = await check("stack.state")
      expect(result.status).toBe("fail")
      expect(result.fix?.command).toBe(
        `aws cloudformation delete-stack --stack-name Ctxpipe --region ${REGION}`,
      )
    })
    it("names the profile of the run in the repair command", async () => {
      writeFileSync(
        join(home, ".aws/credentials"),
        "[sandbox]\naws_access_key_id = AKIAFAKE\naws_secret_access_key = s\n",
      )
      world.stack = { status: "ROLLBACK_COMPLETE", resources: [] }
      const result = await check("stack.state", {
        dir: appDir,
        profile: "sandbox",
      })
      expect(result.fix?.command).toBe(
        `aws cloudformation delete-stack --stack-name Ctxpipe --profile sandbox --region ${REGION}`,
      )
    })

    it("fails for DELETE_FAILED", async () => {
      world.stack = { status: "DELETE_FAILED", resources: [] }
      expect((await check("stack.state")).status).toBe("fail")
    })
    it("passes for a stack that can take an update", async () => {
      world.stack = { status: "UPDATE_ROLLBACK_COMPLETE", resources: [] }
      expect((await check("stack.state")).status).toBe("pass")
    })
  })

  describe("ses", () => {
    it("ses.identity fails when an identity of the sender domain is there that the stack does not own", async () => {
      world.sesIdentities = [ZONE_NAME]
      const result = await check("ses.identity")
      expect(result.status).toBe("fail")
      expect(result.detail).toContain(ZONE_NAME)
    })

    it("ses.identity passes when the stack owns the identity", async () => {
      world.sesIdentities = [ZONE_NAME]
      world.stack = {
        status: "UPDATE_COMPLETE",
        resources: [{ type: "AWS::SES::EmailIdentity", physicalId: ZONE_NAME }],
      }
      expect((await check("ses.identity")).status).toBe("pass")
    })

    it("ses.sandbox warns, by deploy, with the text and the wait for the person", async () => {
      world.ses.production = false
      const result = await check("ses.sandbox")
      expect(result.status).toBe("warn")
      expect(result.fix).toMatchObject({ byDeploy: true })
      expect(result.fix?.say).toContain("admin@person.test")
      expect(result.fix?.wait).toContain("24 hours")
    })
  })

  describe("bedrock.models", () => {
    it("needs a person for a model that is not available for this account", async () => {
      world.modelErrors["us.amazon.nova-2-lite-v1:0"] = {
        status: 403,
        type: "AccessDeniedException",
        message: "This model version is not available for this account.",
      }
      const result = await check("bedrock.models")
      expect(result.status).toBe("needs_person")
      expect(result.fix?.say).toContain("us.amazon.nova-2-lite-v1:0")
    })

    it("needs a person for an explicit deny of an SCP", async () => {
      world.modelErrors["openai.gpt-oss-120b-1:0"] = {
        status: 403,
        type: "AccessDeniedException",
        message:
          "User: arn:aws:sts::111122223333:assumed-role/Admin/p is not authorized to perform: bedrock:InvokeModel with an explicit deny in a service control policy",
      }
      expect((await check("bedrock.models")).status).toBe("needs_person")
    })

    it("fails for a model id that the region does not serve", async () => {
      world.modelErrors["us.cohere.embed-v4:0"] = {
        status: 400,
        type: "ValidationException",
        message: "The provided model identifier is invalid.",
      }
      const result = await check("bedrock.models")
      expect(result.status).toBe("fail")
      expect(result.fix?.say).toContain("default models")
    })

    it("warns ('not tested') when Bedrock does not answer, in place of a pass", async () => {
      world.modelErrors["us.cohere.embed-v4:0"] = {
        status: 503,
        type: "ServiceUnavailableException",
        message: "Service unavailable",
      }
      expect((await check("bedrock.models")).status).toBe("warn")
    })

    it("passes when a model is throttled, because the account can call it", async () => {
      world.modelErrors["us.cohere.embed-v4:0"] = {
        status: 429,
        type: "ThrottlingException",
        message: "Too many requests",
      }
      expect((await check("bedrock.models")).status).toBe("pass")
    })
  })

  it("bedrock.quotas warns with the time of a first index at the quota of a new account", async () => {
    world.bedrockQuotas = [
      {
        name: "Cross-region model inference requests per minute for Cohere Embed v4",
        value: 10,
      },
    ]
    const result = await check("bedrock.quotas")
    expect(result.status).toBe("warn")
    // 10 000 chunks in requests of 96 texts, at 10 requests a minute.
    expect(result.detail).toContain("about 11 minutes")
  })

  it("bedrock.quotas needs a person when the embedding quota is 0", async () => {
    world.bedrockQuotas = [
      {
        name: "Cross-region model inference requests per minute for Cohere Embed v4",
        value: 0,
      },
    ]
    expect((await check("bedrock.quotas")).status).toBe("needs_person")
  })

  it("quotas.compute warns when a quota has no usage metric, in place of a use of 0", async () => {
    world.quotas["L-0263D0A3"] = { value: 5 }
    const result = await check("quotas.compute")
    expect(result.status).toBe("warn")
    expect(result.detail).toContain("not known")
  })

  it("quotas.compute needs a person, with the quota code and the value, when the limit minus the use is too small", async () => {
    world.quotas["L-3032A538"] = { value: 16, use: 6 }
    const result = await check("quotas.compute")
    expect(result.status).toBe("needs_person")
    expect(result.fix?.command).toBe(
      `aws service-quotas request-service-quota-increase --service-code fargate --quota-code L-3032A538 --desired-value 18 --region ${REGION}`,
    )
  })

  it("gives the region of --region to deploymentNeeds, not the region of the config", async () => {
    writeFileSync(
      join(appDir, "ctxpipe.aws.json"),
      JSON.stringify({
        stackName: "Ctxpipe",
        region: "eu-west-1",
        domain: DOMAIN,
        adminEmail: "admin@person.test",
        size: "small",
        hostedZoneId: ZONE_ID,
        hostedZoneName: ZONE_NAME,
      }),
    )
    // The fake API serves only REGION: a Bedrock call to eu-west-1 fails.
    const result = await check("bedrock.models", {
      dir: appDir,
      region: REGION,
    })
    expect(result.status).toBe("pass")
    expect(result.detail).toContain(`Bedrock in ${REGION}`)
  })

  it("fails the construct checks, and runs the others, when deploymentNeeds throws", async () => {
    writeFileSync(
      join(appDir, "node_modules/@ctxpipe/aws-cdk/index.js"),
      'exports.deploymentNeeds = () => { throw new Error("bad props") }',
    )
    const output = await doctor()
    const status = Object.fromEntries(output.checks.map((c) => [c.id, c]))
    expect(status["aurora.version"]?.status).toBe("fail")
    expect(status["aurora.version"]?.detail).toContain("bad props")
    expect(status["stack.state"]?.status).toBe("pass")
    expect(status["dns.delegation"]?.status).toBe("pass")
  })

  it("aurora.version fails when the region no longer offers the pinned version", async () => {
    world.auroraVersions = [{ version: "16.9", status: "available" }]
    const result = await check("aurora.version")
    expect(result.status).toBe("fail")
    expect(result.fix?.command).toContain("@ctxpipe/aws-cdk")
  })

  describe("decision.key", () => {
    it("needs a person when neither the secret nor OPENROUTER_API_KEY is there", async () => {
      world.secret = undefined
      const result = await check("decision.key")
      expect(result.status).toBe("needs_person")
      expect(result.fix?.say).toContain(
        "ctxpipe/Ctxpipe/decision-model-api-key",
      )
      expect(world.calls).not.toContain("openrouter:key")
    })

    it("warns ('not tested') and makes no call when the caller cannot read the secret", async () => {
      world.secret = { value: GOOD_KEY, readable: false }
      const result = await check("decision.key")
      expect(result.status).toBe("warn")
      expect(result.detail).toContain("Not tested")
      expect(world.calls).not.toContain("openrouter:key")
    })

    it("warns, by deploy, when only the variable is set and OpenRouter accepts it", async () => {
      world.secret = undefined
      vi.stubEnv("OPENROUTER_API_KEY", GOOD_KEY)
      const result = await check("decision.key")
      expect(result.status).toBe("warn")
      expect(result.fix?.byDeploy).toBe(true)
      expect(world.calls).toContain("openrouter:key")
    })

    it("needs a person when OpenRouter does not accept the key, and never prints it", async () => {
      world.secret = { value: "sk-or-revoked", readable: true }
      const result = await check("decision.key")
      expect(result.status).toBe("needs_person")
      expect(JSON.stringify(result)).not.toContain("sk-or-revoked")
    })

    it("needs a person for a key with a line break, makes no call and never prints it", async () => {
      world.secret = { value: "sk-or-secret\r\nX-Evil: 1", readable: true }
      const result = await check("decision.key")
      expect(result.status).toBe("needs_person")
      expect(JSON.stringify(result)).not.toContain("sk-or-secret")
      expect(world.calls).not.toContain("openrouter:key")
    })

    it("needs a person when the key has no credit left", async () => {
      world.openRouterKeys[GOOD_KEY] = 0
      expect((await check("decision.key")).status).toBe("needs_person")
    })
  })
})
