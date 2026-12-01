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

import {
  type CheckResult,
  exitCodeOf,
  UsageError,
} from "../../../src/aws/result.js"
import { runVerify, type VerifyFlags } from "../../../src/aws/verify/index.js"
import { fakeOrigin } from "../../fake-origin.js"
import {
  ADMIN,
  APP_URL_OUTPUT,
  awsHandlers,
  dropOutput,
  edit,
  editJson,
  editXml,
  jsonError,
  KNOWLEDGE,
  NO_IDENTITY,
  NO_STACK,
  ORIGIN,
  queryError,
  recordedWorld,
  REGION,
  SANDBOX,
  SANDBOX_OUTPUT,
  VERIFIED_IDENTITY,
  withInstances,
  type World,
} from "./fake-aws.js"

const API_KEY = "ctx_test_key"

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterAll(() => server.close())

let world: World
let home: string
let appDir: string

beforeEach(() => {
  world = recordedWorld()
  server.resetHandlers(
    ...awsHandlers(world, "verified"),
    ...fakeOrigin(ORIGIN, { apiKey: API_KEY }).handlers,
  )
  home = mkdtempSync(join(tmpdir(), "ctxpipe-verify-"))
  mkdirSync(join(home, ".aws"))
  writeFileSync(join(home, ".aws/config"), "")
  writeFileSync(join(home, ".aws/credentials"), "")
  appDir = join(home, "ctxpipe-aws")
  mkdirSync(appDir)
  writeFileSync(
    join(appDir, "ctxpipe.aws.json"),
    JSON.stringify({
      stackName: "Ctxpipe",
      region: REGION,
      domain: "ctxpipe.example.com",
      adminEmail: ADMIN,
      size: "small",
      hostedZoneId: "Z0FAKEZONE",
      hostedZoneName: "example.com",
    }),
  )
  vi.unstubAllEnvs()
  vi.stubEnv("HOME", home)
  vi.stubEnv("AWS_CONFIG_FILE", join(home, ".aws/config"))
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(home, ".aws/credentials"))
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAFAKE")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fake-secret")
  for (const name of [
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "CTXPIPE_API_KEY",
  ])
    vi.stubEnv(name, undefined)
})

const verify = (flags: VerifyFlags = { dir: appDir }) =>
  runVerify(flags, () => {})

async function check(id: string, flags?: VerifyFlags): Promise<CheckResult> {
  const { checks } = await verify(flags)
  const found = checks.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`No check ${id}`)
  return found
}

describe("ctxpipe aws verify, on the recorded answers of a live stack", () => {
  it("passes the working deploy with reads only, and ends with the next steps", async () => {
    const output = await verify()
    expect(output.checks.map((c) => [c.id, c.status])).toEqual([
      ["aws.credentials", "pass"],
      ["stack.status", "pass"],
      ["ecs.services", "pass"],
      ["sandbox.host", "pass"],
      ["knowledge.store", "pass"],
      ["ses.admin", "pass"],
      ["target.status", "pass"],
      ["target.ui", "pass"],
      ["target.oauth_metadata", "pass"],
      ["target.oauth_server", "pass"],
      ["target.mcp_challenge", "pass"],
      ["target.openapi", "pass"],
      ["target.mcp_read", "skip"],
    ])
    expect(exitCodeOf(output.checks)).toBe(0)
    expect(output.origin).toBe(ORIGIN)
    expect(output.checks[1]?.detail).toContain("UPDATE_COMPLETE")
    expect(output.checks[4]?.detail).toContain(
      `${KNOWLEDGE.instance} is in service and healthy, and it registered its address ${KNOWLEDGE.ip}`,
    )
    expect(output.nextSteps).toEqual([
      `Open ${ORIGIN} and sign up with ${ADMIN}.`,
      expect.stringMatching(/Connectors.*GitHub.*docs\.ctxpipe\.ai/),
    ])
    for (const call of world.calls) expect(call).toMatch(/:(Get|Describe|List)/)
  })

  it("runs the MCP read with the key of --api-key-env", async () => {
    vi.stubEnv("CTXPIPE_API_KEY", API_KEY)
    const read = await check("target.mcp_read", {
      dir: appDir,
      apiKeyEnv: "CTXPIPE_API_KEY",
    })
    expect(read).toMatchObject({ status: "pass" })
    expect(read.detail).toMatch(/list_workspaces answered/)
  })

  it("gives a usage error when --api-key-env names a variable that is not set", async () => {
    await expect(
      verify({ dir: appDir, apiKeyEnv: "CTXPIPE_API_KEY" }),
    ).rejects.toThrow(UsageError)
    expect(world.calls).toEqual([])
  })

  it("works with only the stack name and the region, with no app folder", async () => {
    const output = await verify({
      dir: join(home, "no-app"),
      stackName: "Ctxpipe",
      region: REGION,
    })
    expect(output.origin).toBe(ORIGIN)
    // Without the admin address, the SES identity is not known.
    expect(output.checks.find((c) => c.id === "ses.admin")).toMatchObject({
      status: "warn",
      fix: { say: expect.stringMatching(/--admin-email/) },
    })
    expect(exitCodeOf(output.checks)).toBe(0)
    expect(output.nextSteps?.[0]).toBe(
      `Open ${ORIGIN} and sign up with the admin address.`,
    )
    const withAdmin = await check("ses.admin", {
      dir: join(home, "no-app"),
      region: REGION,
      adminEmail: ADMIN,
    })
    expect(withAdmin.status).toBe("pass")
  })

  it("asks for a sign-in, and skips the rest, when the credentials do not work", async () => {
    // Hand-written: the live session was valid.
    edit(world, "sts:GetCallerIdentity", () =>
      queryError("ExpiredToken", "The security token is expired", 403),
    )
    const output = await verify()
    expect(output.checks[0]).toMatchObject({
      id: "aws.credentials",
      status: "needs_person",
    })
    expect(output.checks.slice(1).every((c) => c.status === "skip")).toBe(true)
    expect(exitCodeOf(output.checks)).toBe(2)
    expect(output.nextSteps).toBeUndefined()
  })

  it("gives the sign-in command of the profile: SSO login, else aws configure", async () => {
    writeFileSync(
      join(home, ".aws/config"),
      [
        "[profile sso-person]",
        "sso_session = company",
        "sso_account_id = 111122223333",
        "sso_role_name = Admin",
        "region = us-east-1",
        "[sso-session company]",
        "sso_start_url = https://company.awsapps.com/start",
        "sso_region = us-east-1",
        "[profile keys]",
        "region = us-east-1",
        "",
      ].join("\n"),
    )
    writeFileSync(
      join(home, ".aws/credentials"),
      "[keys]\naws_access_key_id = AKIAKEYS\naws_secret_access_key = x\n",
    )
    // Hand-written: the live session was valid.
    edit(world, "sts:GetCallerIdentity", () =>
      queryError("ExpiredToken", "The security token is expired", 403),
    )
    const sso = await check("aws.credentials", {
      dir: appDir,
      profile: "sso-person",
    })
    expect(sso).toMatchObject({
      status: "needs_person",
      fix: { command: "aws sso login --profile sso-person" },
    })
    const keys = await check("aws.credentials", {
      dir: appDir,
      profile: "keys",
    })
    expect(keys.status).toBe("needs_person")
    expect(keys.fix?.command).toBe("aws configure --profile keys")
  })

  it("fails when there is no stack, and gives the deploy command of the app folder", async () => {
    edit(world, "cloudformation:DescribeStacks", () => NO_STACK)
    const output = await verify()
    expect(output.checks.find((c) => c.id === "stack.status")).toMatchObject({
      status: "fail",
      fix: { command: `npx ctxpipe@latest aws deploy --yes --dir ${appDir}` },
    })
    expect(output.checks.find((c) => c.id === "target")).toMatchObject({
      status: "skip",
    })
    expect(exitCodeOf(output.checks)).toBe(1)
    expect(output.nextSteps).toBeUndefined()

    // The app folder deploys another stack than the one of this run.
    const other = await check("stack.status", {
      dir: appDir,
      stackName: "Other",
    })
    expect(other.status).toBe("fail")
    expect(other.fix?.command).toBeUndefined()
    expect(other.fix?.say).toMatch(/--stack-name, --region and --profile/)
  })

  it.each([
    ["UPDATE_IN_PROGRESS", /Wait until it ends/],
    ["UPDATE_ROLLBACK_COMPLETE", /doctor/],
    ["ROLLBACK_COMPLETE", /doctor/],
  ])("fails for the stack status %s", async (status, say) => {
    // Hand-written: the live stack was UPDATE_COMPLETE.
    edit(world, "cloudformation:DescribeStacks", (a) =>
      editXml(a, "StackStatus", status),
    )
    const result = await check("stack.status")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain(status)
    expect(result.fix?.say).toMatch(say)
  })

  it("passes CREATE_COMPLETE", async () => {
    // Hand-written: the live stack was UPDATE_COMPLETE.
    edit(world, "cloudformation:DescribeStacks", (a) =>
      editXml(a, "StackStatus", "CREATE_COMPLETE"),
    )
    expect((await check("stack.status")).status).toBe("pass")
  })

  it("gives doctor the stack, the region and the profile of the run", async () => {
    // Hand-written: the live stack was UPDATE_COMPLETE.
    edit(world, "cloudformation:DescribeStacks", (a) =>
      editXml(a, "StackStatus", "UPDATE_ROLLBACK_COMPLETE"),
    )
    writeFileSync(
      join(home, ".aws/credentials"),
      "[keys]\naws_access_key_id = AKIAKEYS\naws_secret_access_key = x\n",
    )
    const result = await check("stack.status", {
      dir: join(home, "no-app"),
      stackName: "Ctxpipe",
      region: REGION,
      profile: "keys",
    })
    expect(result.fix?.command).toBe(
      "npx ctxpipe@latest aws doctor --stack-name Ctxpipe --region us-east-1 --profile keys",
    )
  })

  it("fails when an ECS service runs fewer tasks than its desired count", async () => {
    // Hand-written: each live service ran its desired count.
    edit(world, "ecs:DescribeServices", (a) =>
      editJson(a, (body) => {
        const services = body.services as { runningCount: number }[]
        if (services[3]) services[3].runningCount = 0
      }),
    )
    const result = await check("ecs.services")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(/WorkerService\S* runs 0 of 1 tasks/)
    expect(result.fix?.command).toMatch(/^aws ecs describe-services --cluster /)
    expect(result.fix?.command).toMatch(/--region us-east-1$/)
  })

  it("fails while an ECS rollout runs", async () => {
    // Hand-written: no live rollout ran.
    edit(world, "ecs:DescribeServices", (a) =>
      editJson(a, (body) => {
        const service = (body.services as { deployments: unknown[] }[])[0]
        if (service) service.deployments.push(service.deployments[0])
      }),
    )
    const result = await check("ecs.services")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(/has 2 deployments/)
  })

  it("fails when a service has no deployment", async () => {
    // Hand-written: each live service had one deployment.
    edit(world, "ecs:DescribeServices", (a) =>
      editJson(a, (body) => {
        const service = (body.services as { deployments: unknown[] }[])[0]
        if (service) service.deployments = []
      }),
    )
    const result = await check("ecs.services")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(/BackendService\S* has 0 deployments/)
  })

  it("fails while the one deployment of a service is still rolling out", async () => {
    // Hand-written: each live deployment was COMPLETED.
    edit(world, "ecs:DescribeServices", (a) =>
      editJson(a, (body) => {
        const service = (
          body.services as { deployments: { rolloutState: string }[] }[]
        )[0]
        if (service?.deployments[0])
          service.deployments[0].rolloutState = "IN_PROGRESS"
      }),
    )
    const result = await check("ecs.services")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(/BackendService\S* has a rollout IN_PROGRESS/)
  })

  it("fails a denied read call, with no next steps", async () => {
    // Hand-written: the live session could read.
    edit(world, "ecs:DescribeServices", () =>
      jsonError(
        "AccessDeniedException",
        "not authorized: ecs:DescribeServices",
      ),
    )
    const output = await verify()
    expect(output.checks.find((c) => c.id === "ecs.services")).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/could not run: AccessDeniedException/),
    })
    expect(exitCodeOf(output.checks)).toBe(1)
    expect(output.nextSteps).toBeUndefined()
  })

  it("fails when the knowledge store host is not in service and healthy", async () => {
    // Hand-written: the live host was in service and healthy.
    edit(
      world,
      "autoscaling:DescribeAutoScalingGroups",
      (a) =>
        withInstances(a, [
          { id: "i-0new", state: "Pending", health: "Healthy" },
        ]),
      "KnowledgeStore",
    )
    const result = await check("knowledge.store")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("i-0new Pending Healthy")
    expect(result.fix?.command).toMatch(/describe-scaling-activities/)

    world.edits = []
    edit(
      world,
      "autoscaling:DescribeAutoScalingGroups",
      (a) =>
        withInstances(a, [
          { id: KNOWLEDGE.instance, state: "InService", health: "Unhealthy" },
        ]),
      "KnowledgeStore",
    )
    expect((await check("knowledge.store")).status).toBe("fail")
  })

  it("fails while a replacement runs, also when the old host is still registered", async () => {
    // Hand-written: no live replacement ran.
    edit(
      world,
      "autoscaling:DescribeAutoScalingGroups",
      (a) =>
        withInstances(a, [
          { id: KNOWLEDGE.instance, state: "InService", health: "Healthy" },
          { id: "i-0new", state: "InService", health: "Healthy" },
        ]),
      "KnowledgeStore",
    )
    const result = await check("knowledge.store")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain(
      `does not have one instance that is in service and healthy: ${KNOWLEDGE.instance} InService Healthy, i-0new InService Healthy`,
    )
  })

  it("fails a replacement host that is in service but has not passed its readiness probe", async () => {
    // Hand-written: the Cloud Map name still has the address of the old host.
    edit(
      world,
      "autoscaling:DescribeAutoScalingGroups",
      (a) =>
        withInstances(a, [
          { id: "i-0new", state: "InService", health: "Healthy" },
        ]),
      "KnowledgeStore",
    )
    edit(
      world,
      "ssm:DescribeInstanceInformation",
      (a) =>
        editJson(a, (body) => {
          body.InstanceInformationList = [
            { InstanceId: "i-0new", IPAddress: "10.0.9.90" },
          ]
        }),
      "i-0new",
    )
    const result = await check("knowledge.store")
    expect(result.status).toBe("fail")
    expect(result.detail).toBe(
      `The knowledge store i-0new is in service, but it has not reported ready: the Cloud Map name has ${KNOWLEDGE.ip}, and the instance has 10.0.9.90.`,
    )
    expect(result.fix?.wait).toBe("about 10 minutes")
  })

  it("fails a host that never registered its Cloud Map name", async () => {
    // Hand-written: each live host was registered.
    edit(world, "servicediscovery:ListInstances", (a) =>
      editJson(a, (body) => {
        body.Instances = []
      }),
    )
    const result = await check("sandbox.host")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("the Cloud Map name has no address")
  })

  it("fails a host that Systems Manager does not know yet", async () => {
    // Hand-written: SSM knew each live host.
    edit(
      world,
      "ssm:DescribeInstanceInformation",
      (a) =>
        editJson(a, (body) => {
          body.InstanceInformationList = []
        }),
      SANDBOX.instance,
    )
    const result = await check("sandbox.host")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("no address in Systems Manager yet")
  })

  it("skips the sandbox host when the stack has none", async () => {
    // Hand-written: the live stack had a sandbox host.
    edit(world, "cloudformation:DescribeStacks", (a) =>
      dropOutput(a, SANDBOX_OUTPUT),
    )
    expect((await check("sandbox.host")).status).toBe("skip")
  })

  it("fails when a complete stack has no origin for the target checks", async () => {
    // Hand-written: the live stack had the output AppUrl.
    edit(world, "cloudformation:DescribeStacks", (a) =>
      dropOutput(a, APP_URL_OUTPUT),
    )
    const output = await verify()
    expect(output.checks.find((c) => c.id === "target")).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/no output AppUrl/),
    })
    expect(exitCodeOf(output.checks)).toBe(1)
    expect(output.nextSteps).toBeUndefined()
  })

  it("asks the person to click the SES link while the admin identity is pending", async () => {
    // The domain is no identity (recorded). Hand-written: the live address
    // identity was verified, not pending.
    server.use(...awsHandlers(world, "none"))
    edit(world, `email:GetEmailIdentity ${ADMIN}`, () =>
      editJson(VERIFIED_IDENTITY, (body) => {
        body.VerificationStatus = "PENDING"
        body.VerifiedForSendingStatus = false
      }),
    )
    const output = await verify()
    expect(output.checks.find((c) => c.id === "ses.admin")).toMatchObject({
      status: "needs_person",
      fix: {
        command: `aws ses verify-email-identity --email-address ${ADMIN} --region us-east-1`,
        say: expect.stringMatching(/click the verification link/),
      },
    })
    expect(exitCodeOf(output.checks)).toBe(2)
    expect(output.nextSteps).toHaveLength(2)
  })

  it("fails when the admin address is no SES identity, with the command that makes it", async () => {
    server.use(...awsHandlers(world, "none"))
    const result = await check("ses.admin")
    expect(result.status).toBe("fail")
    expect(result.fix?.command).toBe(
      `aws sesv2 create-email-identity --email-identity ${ADMIN} --tags Key=ctxpipe:stack,Value=Ctxpipe --region us-east-1`,
    )
  })

  it("passes when the domain of the admin address is a verified identity", async () => {
    server.use(...awsHandlers(world, "none"))
    // Hand-written: no live domain identity of the admin address.
    edit(world, "email:GetEmailIdentity person.test", () =>
      editJson(VERIFIED_IDENTITY, (body) => {
        body.IdentityType = "DOMAIN"
      }),
    )
    const result = await check("ses.admin")
    expect(result.status).toBe("pass")
    expect(result.detail).toContain("person.test")
  })

  it("passes when a parent domain of the admin address is a verified identity", async () => {
    // Hand-written: the live admin address had no subdomain. A verified
    // domain identity also covers its subdomains in SES.
    const admin = "admin@team.person.test"
    edit(world, `email:GetEmailIdentity ${admin}`, () => NO_IDENTITY)
    edit(world, "email:GetEmailIdentity team.person.test", () => NO_IDENTITY)
    edit(world, "email:GetEmailIdentity person.test", () =>
      editJson(VERIFIED_IDENTITY, (body) => {
        body.IdentityType = "DOMAIN"
      }),
    )
    const result = await check("ses.admin", {
      dir: join(home, "no-app"),
      region: REGION,
      adminEmail: admin,
    })
    expect(result.status).toBe("pass")
    expect(result.detail).toContain("identity person.test is verified")
  })

  it("skips the SES identity with production access", async () => {
    // Hand-written: the live account was in the SES sandbox.
    edit(world, "email:GetAccount", (a) =>
      editJson(a, (body) => {
        body.ProductionAccessEnabled = true
      }),
    )
    expect((await check("ses.admin")).status).toBe("skip")
    expect(world.calls).not.toContain(`email:GetEmailIdentity ${ADMIN}`)
  })

  it("fails, with no next steps, when a target check fails", async () => {
    server.use(
      http.get(`${ORIGIN}/.status`, () =>
        HttpResponse.json({ status: "starting" }, { status: 503 }),
      ),
    )
    const output = await verify()
    expect(output.checks.find((c) => c.id === "target.status")).toMatchObject({
      status: "fail",
      detail: "GET /.status gave 503",
    })
    expect(exitCodeOf(output.checks)).toBe(1)
    expect(output.nextSteps).toBeUndefined()
  })
})

describe("ctxpipe aws verify, external DNS (ADR-076 decision 7.2)", () => {
  // Hand-written: the recorded stack has a Route 53 zone, so it has no output
  // DnsRecords. These tests give the stack the output of a stack with
  // external DNS, at the origin `https://<domain>`. The DNS lookup is real:
  // `localhost` resolves on each host, and `.invalid` never does (RFC 6761).
  // CTX-1857 records these answers from a live stack with external DNS.
  const dkim = (domain: string) =>
    ["a1", "b2", "c3"].map((token) => ({
      name: `${token}._domainkey.${domain}`,
      type: "CNAME",
      value: `${token}.dkim.amazonses.com`,
    }))
  function externalDns(domain: string, dkimStatus: string) {
    const records = [
      {
        name: domain,
        type: "CNAME",
        value: "ctxpi-alb-1.us-east-1.elb.amazonaws.com",
      },
      ...dkim(domain),
    ]
    edit(world, "cloudformation:DescribeStacks", (a) => ({
      ...a,
      body: a.body
        .replace(ORIGIN, `https://${domain}`)
        .replace(
          "<Outputs>",
          `<Outputs><member><OutputKey>CtxPipeOutputsDnsRecords1A2B3C4D</OutputKey><OutputValue>${JSON.stringify(records)}</OutputValue></member>`,
        ),
    }))
    edit(world, `email:GetEmailIdentity ${domain}`, () =>
      editJson(VERIFIED_IDENTITY, (body) => {
        body.IdentityType = "DOMAIN"
        body.DkimAttributes = {
          ...(body.DkimAttributes as object),
          SigningEnabled: true,
          Status: dkimStatus,
        }
      }),
    )
  }

  it("passes when the domain resolves and SES found the DKIM records", async () => {
    externalDns("localhost", "SUCCESS")
    server.use(...fakeOrigin("https://localhost", { apiKey: API_KEY }).handlers)
    const output = await verify()
    const byId = Object.fromEntries(output.checks.map((c) => [c.id, c]))
    expect(byId["dns.resolve"]?.status).toBe("pass")
    expect(byId["ses.dkim"]).toMatchObject({
      status: "pass",
      detail: expect.stringContaining("localhost: the DKIM status is SUCCESS"),
    })
    expect(byId["target.status"]?.status).toBe("pass")
    expect(exitCodeOf(output.checks)).toBe(0)
    expect(world.calls).toContain("email:GetEmailIdentity localhost")
  })

  it("fails ses.dkim, not dns.resolve, when the SES read is denied", async () => {
    externalDns("localhost", "SUCCESS")
    server.use(...fakeOrigin("https://localhost", { apiKey: API_KEY }).handlers)
    edit(world, "email:GetEmailIdentity localhost", () =>
      jsonError(
        "AccessDeniedException",
        "not authorized: ses:GetEmailIdentity",
      ),
    )
    const output = await verify()
    const byId = Object.fromEntries(output.checks.map((c) => [c.id, c]))
    expect(byId["dns.resolve"]?.status).toBe("pass")
    expect(byId["ses.dkim"]).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("not authorized: ses:GetEmailIdentity"),
    })
    expect(byId["target.status"]?.status).toBe("pass")
    expect(exitCodeOf(output.checks)).toBe(1)
  })

  it("asks the DNS admin for the records while the domain does not resolve and DKIM is pending", async () => {
    externalDns("ctxpipe.invalid", "PENDING")
    const output = await verify()
    const byId = Object.fromEntries(output.checks.map((c) => [c.id, c]))
    expect(byId["dns.resolve"]).toMatchObject({
      status: "needs_person",
      detail: "ctxpipe.invalid does not resolve.",
      fix: {
        say: expect.stringContaining(
          "CNAME ctxpipe.invalid → ctxpi-alb-1.us-east-1.elb.amazonaws.com",
        ),
      },
    })
    expect(byId["ses.dkim"]).toMatchObject({
      status: "needs_person",
      detail: expect.stringContaining("is PENDING"),
      fix: {
        say: expect.stringContaining(
          "CNAME a1._domainkey.ctxpipe.invalid → a1.dkim.amazonses.com",
        ),
      },
    })
    // No fake origin: a request to ctxpipe.invalid fails its DNS lookup.
    expect(output.checks.filter((c) => c.id.startsWith("target"))).toEqual([
      { id: "target", status: "skip", detail: "Needs dns.resolve." },
    ])
    expect(exitCodeOf(output.checks)).toBe(2)
  })

  it("makes the target checks a person step when the origin sends to the login of another host", async () => {
    // Hand-written: a proxy in front of the origin (Cloudflare Access) sends
    // a host that has not signed in to its login.
    // CTX-1857 records this answer.
    const login =
      "https://team.cloudflareaccess.com/cdn-cgi/access/login/ctxpipe.example.com"
    server.use(
      http.get(
        `${ORIGIN}/.status`,
        () =>
          new HttpResponse(null, { status: 302, headers: { location: login } }),
      ),
    )
    const output = await verify()
    expect(output.checks.filter((c) => c.id.startsWith("target"))).toEqual([
      {
        id: "target",
        status: "needs_person",
        detail: expect.stringContaining(
          "sends this host to the login of team.cloudflareaccess.com",
        ),
        fix: { say: expect.stringContaining(`Open ${ORIGIN} in your browser`) },
      },
    ])
    expect(exitCodeOf(output.checks)).toBe(2)
  })
})
