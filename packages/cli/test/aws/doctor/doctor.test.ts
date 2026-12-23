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
  CERT_ARN,
  DOMAIN,
  GOOD_KEY,
  healthyWorld,
  NAME_SERVERS,
  REGION,
  userVpc,
  VPC_ID,
  type World,
  writeApp,
  ZONE_ID,
  ZONE_NAME,
} from "./fake-aws.js"

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterAll(() => server.close())

let world: World
let home: string
let appDir: string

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
    "DECISION_MODEL_API_KEY",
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
      "network.vpc",
      "dns.zone",
      "dns.delegation",
      "dns.record",
      "dns.certificate",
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
    // A new VPC, and the stack makes the certificate in the zone.
    expect(
      output.checks.filter((c) => c.status !== "pass").map((c) => c.id),
    ).toEqual(["network.vpc", "dns.certificate"])
    expect(output.monthlyCostUsd).toBe(286)
    // Doctor changes nothing: each AWS call is a read, or one small call to a Bedrock model.
    const writes = world.calls.filter(
      (call) =>
        !/^(\w+:(Get|List|Describe)|bedrock:(converse|invoke) |dns:)/.test(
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
      // The secret of the key depends on --decision-provider of init.
      "decision.key": "skip",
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
    it("before init, the DNS is external when no public zone holds the domain", async () => {
      world.zones = [
        { id: "ZPRIVATE", name: ZONE_NAME, private: true, nameServers: [] },
        { id: "ZOTHER", name: "other.test", nameServers: NAME_SERVERS },
      ]
      const output = await doctor({ dir: join(home, "none"), domain: DOMAIN })
      const status = Object.fromEntries(output.checks.map((c) => [c.id, c]))
      expect(status["dns.zone"]?.status).toBe("skip")
      expect(status["dns.zone"]?.detail).toContain("External DNS")
      for (const id of ["dns.delegation", "dns.record"]) {
        expect(status[id]?.status).toBe("skip")
        expect(status[id]?.detail).toContain("External DNS")
      }
      expect(status["dns.certificate"]).toMatchObject({
        status: "warn",
        fix: { byDeploy: true },
      })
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

    it("ses.sandbox needs no deploy fix for an admin address in the sender domain", async () => {
      world.ses.production = false
      const result = await check("ses.sandbox", {
        dir: appDir,
        adminEmail: `admin@${ZONE_NAME}`,
      })
      expect(result.status).toBe("warn")
      expect(result.fix?.byDeploy).toBe(false)
      expect(result.fix?.say).toContain("no extra step")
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

  describe("external DNS (no zone in ctxpipe.aws.json)", () => {
    const external = (config: Record<string, unknown> = {}) =>
      writeApp(appDir, {
        hostedZoneId: undefined,
        hostedZoneName: undefined,
        ...config,
      })

    it("skips the zone checks and warns, by deploy, when no certificate covers the domain", async () => {
      external()
      world.certificates = [
        { arn: `${CERT_ARN}0`, domain: "other.example.com", status: "ISSUED" },
      ]
      const output = await doctor()
      const status = Object.fromEntries(output.checks.map((c) => [c.id, c]))
      expect(status["dns.zone"]?.status).toBe("skip")
      expect(status["dns.delegation"]?.status).toBe("skip")
      expect(status["dns.record"]?.status).toBe("skip")
      expect(status["dns.certificate"]).toMatchObject({
        status: "warn",
        fix: { byDeploy: true },
      })
      // No Route 53 call: the config says that the DNS is external.
      expect(world.calls.some((call) => call.startsWith("route53:"))).toBe(
        false,
      )
    })

    it("passes for the issued certificate of ctxpipe.aws.json", async () => {
      external({ certificateArn: CERT_ARN })
      world.certificates = [{ arn: CERT_ARN, domain: DOMAIN, status: "ISSUED" }]
      expect((await check("dns.certificate")).status).toBe("pass")
    })

    it("passes for a wildcard certificate of the parent domain", async () => {
      external({ certificateArn: CERT_ARN })
      world.certificates = [
        { arn: CERT_ARN, domain: `*.${ZONE_NAME}`, status: "ISSUED" },
      ]
      expect((await check("dns.certificate")).status).toBe("pass")
    })

    it("needs a person, with the validation record, while the certificate is pending", async () => {
      external({ certificateArn: CERT_ARN })
      world.certificates = [
        { arn: CERT_ARN, domain: DOMAIN, status: "PENDING_VALIDATION" },
      ]
      const result = await check("dns.certificate")
      expect(result.status).toBe("needs_person")
      expect(result.fix?.say).toContain(
        `CNAME _0a1b2c.${DOMAIN}. → _9f8e7d.abcdefgh.acm-validations.aws.`,
      )
    })

    it("fails for a certificate that is expired or does not cover the domain", async () => {
      external({ certificateArn: CERT_ARN })
      world.certificates = [
        { arn: CERT_ARN, domain: DOMAIN, status: "EXPIRED" },
      ]
      expect((await check("dns.certificate")).status).toBe("fail")
      world.certificates = [
        { arn: CERT_ARN, domain: "a.b.example.com", status: "ISSUED" },
      ]
      const result = await check("dns.certificate")
      expect(result.status).toBe("fail")
      expect(result.fix?.say).toContain("certificateArn")
    })

    it("warns, by deploy, when an issued certificate covers the domain and the config does not name it", async () => {
      external()
      world.certificates = [{ arn: CERT_ARN, domain: DOMAIN, status: "ISSUED" }]
      const result = await check("dns.certificate")
      expect(result).toMatchObject({ status: "warn", fix: { byDeploy: true } })
      expect(result.fix?.say).toContain(CERT_ARN)
    })

    it("checks the certificate of ctxpipe.aws.json with a Route 53 zone too", async () => {
      writeApp(appDir, { certificateArn: CERT_ARN })
      world.certificates = [
        { arn: CERT_ARN, domain: DOMAIN, status: "PENDING_VALIDATION" },
      ]
      expect((await check("dns.certificate")).status).toBe("needs_person")
    })
  })

  describe("network.vpc", () => {
    beforeEach(() => {
      world.vpcs.push(userVpc())
    })

    it("before init with no --vpc-id, names the VPCs of the region other than the default VPC", async () => {
      const result = await check("network.vpc", {
        dir: join(home, "none"),
        domain: DOMAIN,
      })
      expect(result.status).toBe("skip")
      expect(result.detail).toContain(VPC_ID)
      expect(result.detail).toContain("the allowed question vpc")
      expect(result.detail).not.toContain("vpc-0default")
    })

    it("before init, gives no question when the region has only the default VPC", async () => {
      world.vpcs = world.vpcs.filter((vpc) => vpc.isDefault)
      const result = await check("network.vpc", {
        dir: join(home, "none"),
        domain: DOMAIN,
      })
      expect(result.detail).not.toContain("the allowed question vpc")
    })

    it("passes for a VPC with public and private subnets in two zones and no other namespace", async () => {
      const result = await check("network.vpc", { dir: appDir, vpcId: VPC_ID })
      expect(result.status).toBe("pass")
      expect(world.calls).toContain("route53:ListHostedZonesByVPC")
    })

    it("fails for a VPC that the region does not have", async () => {
      const result = await check("network.vpc", {
        dir: appDir,
        vpcId: "vpc-0dead",
      })
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("vpc-0dead")
    })

    it("fails when the private subnets have no egress route in two zones", async () => {
      const vpc = world.vpcs.at(-1)
      const nat = vpc?.routeTables.find((table) => table.id === "rtb-0c0c")
      if (!nat) throw new Error("no private route table")
      nat.blackhole = true
      const result = await check("network.vpc", { dir: appDir, vpcId: VPC_ID })
      expect(result.status).toBe("fail")
      expect(result.fix?.say).toContain("private subnets with an egress route")
    })

    it("fails when the public subnets are in one zone only", async () => {
      const vpc = world.vpcs.at(-1)
      const table = vpc?.routeTables.find((t) => t.id === "rtb-0b0b")
      if (!table) throw new Error("no public route table")
      table.subnets = ["subnet-0a1"]
      const result = await check("network.vpc", { dir: appDir, vpcId: VPC_ID })
      expect(result.status).toBe("fail")
      expect(result.fix?.say).toContain("public subnets")
    })

    it("fails when a public subnet has too few free addresses for the load balancer", async () => {
      const subnet = world.vpcs
        .at(-1)
        ?.subnets.find((s) => s.id === "subnet-0b1")
      if (!subnet) throw new Error("no subnet")
      subnet.free = 3
      const result = await check("network.vpc", { dir: appDir, vpcId: VPC_ID })
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("subnet-0b1")
    })

    it("fails when another stack has its ctxpipe.local namespace in the VPC, and passes for its own", async () => {
      const vpc = world.vpcs.at(-1)
      if (!vpc) throw new Error("no VPC")
      vpc.privateZones = [
        { name: "ctxpipe.local", namespace: "ns-0other" },
        { name: "corp.internal" },
      ]
      const other = await check("network.vpc", { dir: appDir, vpcId: VPC_ID })
      expect(other.status).toBe("fail")
      expect(other.fix?.say).toContain("Only one ctxpipe stack")
      // The stack has a namespace, but in another VPC: the one here is of another stack.
      world.stack = {
        status: "UPDATE_COMPLETE",
        resources: [
          {
            type: "AWS::ServiceDiscovery::PrivateDnsNamespace",
            physicalId: "ns-0abc",
          },
        ],
      }
      expect(
        (await check("network.vpc", { dir: appDir, vpcId: VPC_ID })).status,
      ).toBe("fail")
      vpc.privateZones[0] = { name: "ctxpipe.local", namespace: "ns-0abc" }
      expect(
        (await check("network.vpc", { dir: appDir, vpcId: VPC_ID })).status,
      ).toBe("pass")
    })

    it("fails when one private subnet has too few free addresses, though the others have many", async () => {
      const subnet = world.vpcs
        .at(-1)
        ?.subnets.find((s) => s.id === "subnet-0b2")
      if (!subnet) throw new Error("no subnet")
      subnet.free = 4
      const result = await check("network.vpc", { dir: appDir, vpcId: VPC_ID })
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("private subnet subnet-0b2 (it has 4)")
    })

    it("before init, does not count the subnet of Agent Vault of a deployed stack", async () => {
      const vpc = world.vpcs.at(-1)
      if (!vpc) throw new Error("no VPC")
      // A /27 has 27 free addresses at most, fewer than a private subnet needs.
      const vault = {
        id: "subnet-0f2",
        zone: "us-east-1a",
        cidr: "10.20.255.224/27",
        free: 26,
      }
      vpc.subnets.push(vault)
      vpc.routeTables
        .find((table) => table.id === "rtb-0c0c")
        ?.subnets.push(vault.id)
      const status = async () =>
        (await check("network.vpc", { dir: appDir, vpcId: VPC_ID })).status
      expect(await status()).toBe("fail")
      Object.assign(vault, { stack: "Ctxpipe" })
      expect(await status()).toBe("pass")
    })

    it("after init, fails when a subnet of ctxpipe.aws.json is gone from the VPC", async () => {
      const subnet = (id: string, zone: string, table: string) => ({
        id,
        availabilityZone: zone,
        routeTableId: table,
        cidr: "10.20.0.0/24",
      })
      writeApp(appDir, {
        network: {
          vpcId: VPC_ID,
          vpcCidr: "10.20.0.0/16",
          agentSubnetCidr: "10.20.255.192/26",
          publicSubnets: [
            subnet("subnet-0a1", "us-east-1a", "rtb-0b0b"),
            subnet("subnet-0b1", "us-east-1b", "rtb-0b0b"),
          ],
          privateSubnets: [
            subnet("subnet-0a2", "us-east-1a", "rtb-0c0c"),
            subnet("subnet-0dead", "us-east-1b", "rtb-0c0c"),
          ],
        },
      })
      const result = await check("network.vpc")
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("subnet-0dead")
      expect(result.fix?.say).toContain(`--vpc-id ${VPC_ID}`)
    })

    it("after init, fails when the first private subnet has no instances for the agents, or another subnet took their range", async () => {
      const subnet = (id: string, zone: string, table: string) => ({
        id,
        availabilityZone: zone,
        routeTableId: table,
        cidr: "10.20.0.0/24",
      })
      writeApp(appDir, {
        network: {
          vpcId: VPC_ID,
          vpcCidr: "10.20.0.0/16",
          agentSubnetCidr: "10.20.255.192/26",
          publicSubnets: [
            subnet("subnet-0a1", "us-east-1a", "rtb-0b0b"),
            subnet("subnet-0b1", "us-east-1b", "rtb-0b0b"),
          ],
          privateSubnets: [
            subnet("subnet-0a2", "us-east-1a", "rtb-0c0c"),
            subnet("subnet-0b2", "us-east-1b", "rtb-0c0c"),
          ],
        },
      })
      expect((await check("network.vpc")).status).toBe("pass")
      world.agentZones = ["us-east-1b"]
      expect((await check("network.vpc")).detail).toContain(
        "m8g.large in us-east-1a",
      )
      world.agentZones = ["us-east-1a"]
      world.vpcs.at(-1)?.subnets.push({
        id: "subnet-0e1",
        zone: "us-east-1a",
        cidr: "10.20.255.0/24",
        free: 250,
      })
      const result = await check("network.vpc")
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("10.20.255.192/26")
    })

    it("after init, fails when a private subnet has another route table, which the subnet of Agent Vault must share", async () => {
      const subnet = (id: string, zone: string, table: string) => ({
        id,
        availabilityZone: zone,
        routeTableId: table,
        cidr: "10.20.0.0/24",
      })
      writeApp(appDir, {
        network: {
          vpcId: VPC_ID,
          vpcCidr: "10.20.0.0/16",
          agentSubnetCidr: "10.20.255.192/26",
          publicSubnets: [
            subnet("subnet-0a1", "us-east-1a", "rtb-0b0b"),
            subnet("subnet-0b1", "us-east-1b", "rtb-0b0b"),
          ],
          privateSubnets: [
            subnet("subnet-0a2", "us-east-1a", "rtb-0d0d"),
            subnet("subnet-0b2", "us-east-1b", "rtb-0c0c"),
          ],
        },
      })
      const result = await check("network.vpc")
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("subnet-0a2")
      expect(result.detail).not.toContain("subnet-0b2")
    })

    it("fails for a new VPC when its first zone does not offer the instances of the agent tasks", async () => {
      const flags = { dir: join(home, "none"), domain: DOMAIN }
      expect((await check("network.vpc", flags)).status).toBe("skip")
      world.agentZones = ["us-east-1b"]
      const result = await check("network.vpc", flags)
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("us-east-1a")
    })

    it("after init, fails when a private subnet of ctxpipe.aws.json holds a network interface that is not of the stack", async () => {
      const subnet = (id: string, zone: string, table: string) => ({
        id,
        availabilityZone: zone,
        routeTableId: table,
        cidr: "10.20.0.0/24",
      })
      writeApp(appDir, {
        network: {
          vpcId: VPC_ID,
          vpcCidr: "10.20.0.0/16",
          agentSubnetCidr: "10.20.255.192/26",
          publicSubnets: [
            subnet("subnet-0a1", "us-east-1a", "rtb-0b0b"),
            subnet("subnet-0b1", "us-east-1b", "rtb-0b0b"),
          ],
          privateSubnets: [
            subnet("subnet-0a2", "us-east-1a", "rtb-0c0c"),
            subnet("subnet-0b2", "us-east-1b", "rtb-0c0c"),
          ],
        },
      })
      world.interfaces = [
        {
          id: "eni-0own",
          subnet: "subnet-0a2",
          description: "ECS task of ctxpipe",
          group: "sg-0own",
          stack: "Ctxpipe",
        },
      ]
      expect((await check("network.vpc")).status).toBe("pass")
      world.interfaces.push({
        id: "eni-0other",
        subnet: "subnet-0b2",
        description: "web server",
        group: "sg-0web",
      })
      const result = await check("network.vpc")
      expect(result.status).toBe("fail")
      expect(result.detail).toContain("eni-0other (web server)")
      expect(result.fix?.say).toContain("the allowed question vpc")
      expect(result.fix?.say).toContain(`--vpc-id ${VPC_ID}`)
    })

    it("quotas.compute gives the VPC of ctxpipe.aws.json to deploymentNeeds, which leaves out the quotas of a new VPC", async () => {
      world.quotas["L-F678F1CE"] = { value: 5, use: 5 }
      expect((await check("quotas.compute")).status).toBe("needs_person")
      writeApp(appDir, {
        network: {
          vpcId: VPC_ID,
          vpcCidr: "10.20.0.0/16",
          agentSubnetCidr: "10.20.255.192/26",
          publicSubnets: [
            {
              id: "subnet-0a1",
              availabilityZone: "us-east-1a",
              routeTableId: "rtb-0b0b",
              cidr: "10.20.0.0/24",
            },
          ],
          privateSubnets: [
            {
              id: "subnet-0a2",
              availabilityZone: "us-east-1a",
              routeTableId: "rtb-0c0c",
              cidr: "10.20.16.0/20",
            },
          ],
        },
      })
      const result = await check("quotas.compute")
      expect(result.status).toBe("pass")
      expect(result.detail).not.toContain("VPCs per Region")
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
        decisionModel: {
          provider: "openrouter",
        },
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
    it("needs a person when the secret is not there, also with DECISION_MODEL_API_KEY set", async () => {
      world.secret = undefined
      // No command copies a key from the environment into the secret.
      vi.stubEnv("DECISION_MODEL_API_KEY", GOOD_KEY)
      const result = await check("decision.key")
      expect(result.status).toBe("needs_person")
      expect(result.fix?.say).toContain(
        "ctxpipe/Ctxpipe/decision-model-api-key/openrouter",
      )
      // The user never gives the key to a shell of the agent.
      expect(result.fix?.say).toContain("in a terminal of your own")
    })

    it("passes a secret that holds one plain key, and does not test it with the provider", async () => {
      world.secret = { value: GOOD_KEY, readable: true }
      const result = await check("decision.key")
      expect(result.status).toBe("pass")
      expect(result.detail).toContain("does not test it")
      expect(JSON.stringify(result)).not.toContain(GOOD_KEY)
    })

    it("warns ('not tested') when the caller cannot read the secret", async () => {
      world.secret = { value: GOOD_KEY, readable: false }
      const result = await check("decision.key")
      expect(result.status).toBe("warn")
      expect(result.detail).toContain("Not tested")
    })

    // CTX-2079: the app gives the whole secret to the provider as the key.
    it.each([
      ["a JSON object", '{"apiKey":"sk-secret","other":"sk-other"}'],
      ["a line break", "sk-secret\r\nX-Evil: 1"],
      ["a line break at the end", "sk-secret\n"],
    ])(
      "needs a person for a secret with %s, and never prints it",
      async (_name, value) => {
        world.secret = { value, readable: true }
        const result = await check("decision.key")
        expect(result.status).toBe("needs_person")
        expect(JSON.stringify(result)).not.toContain("sk-secret")
      },
    )

    it("needs a person for an empty secret, and says that it is empty", async () => {
      world.secret = { value: " ", readable: true }
      const result = await check("decision.key")
      expect(result.status).toBe("needs_person")
      expect(result.detail).toContain("It is empty")
    })

    it("names the secret, and the provider and the endpoint that get the key", async () => {
      writeApp(appDir, {
        decisionModel: {
          provider: "openai",
          baseUrl: "https://models.example.com/v1",
        },
      })
      world.secret = undefined
      const result = await check("decision.key", { dir: appDir })
      expect(result.status).toBe("needs_person")
      expect(result.fix?.say).toMatch(
        "ctxpipe/Ctxpipe/decision-model-api-key/openai",
      )
      expect(result.fix?.say).toContain(
        "decision model of openai at https://models.example.com/v1",
      )
    })
  })
})
