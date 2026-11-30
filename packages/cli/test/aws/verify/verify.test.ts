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
  awsHandlers,
  deployedWorld,
  ORIGIN,
  REGION,
  SANDBOX_OUTPUT,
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
  world = deployedWorld()
  server.resetHandlers(
    ...awsHandlers(world),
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

describe("ctxpipe aws verify", () => {
  it("passes a working deploy with reads only, and ends with the next steps", async () => {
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
    world.credentialsError = "ExpiredToken"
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
    world.credentialsError = "ExpiredToken"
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
    world.stack = undefined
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

  it("fails when a complete stack has no origin for the target checks", async () => {
    world.stack = {
      status: "CREATE_COMPLETE",
      outputs: {
        [SANDBOX_OUTPUT]: "Ctxpipe-CtxPipeSandboxHostAutoScalingGroup-Def456",
      },
    }
    const output = await verify()
    expect(output.checks.find((c) => c.id === "target")).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/no output AppUrl/),
    })
    expect(exitCodeOf(output.checks)).toBe(1)
    expect(output.nextSteps).toBeUndefined()
  })

  it.each([
    ["UPDATE_IN_PROGRESS", /Wait until it ends/],
    ["UPDATE_ROLLBACK_COMPLETE", /doctor/],
    ["ROLLBACK_COMPLETE", /doctor/],
  ])("fails for the stack status %s", async (status, say) => {
    world.stack = {
      status,
      reason: "Resource update cancelled",
      outputs: world.stack?.outputs ?? {},
    }
    const result = await check("stack.status")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain(status)
    expect(result.fix?.say).toMatch(say)
  })

  it("gives doctor the stack, the region and the profile of the run", async () => {
    world.stack = {
      status: "UPDATE_ROLLBACK_COMPLETE",
      outputs: world.stack?.outputs ?? {},
    }
    writeFileSync(
      join(home, ".aws/credentials"),
      "[keys]\naws_access_key_id = AKIAKEYS\naws_secret_access_key = x\n",
    )
    const result = await check("stack.status", {
      dir: join(home, "no-app"),
      stackName: "Other",
      region: REGION,
      profile: "keys",
    })
    expect(result.fix?.command).toBe(
      "npx ctxpipe@latest aws doctor --stack-name Other --region us-east-1 --profile keys",
    )
  })

  it("passes UPDATE_COMPLETE", async () => {
    world.stack = {
      status: "UPDATE_COMPLETE",
      outputs: world.stack?.outputs ?? {},
    }
    expect((await check("stack.status")).status).toBe("pass")
  })

  it("fails when an ECS service runs fewer tasks than its desired count", async () => {
    world.services = world.services.map((s, index) =>
      index === 1 ? { ...s, running: 0 } : s,
    )
    const result = await check("ecs.services")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(/workerService\S* runs 0 of 1 tasks/)
    expect(result.fix?.command).toMatch(/^aws ecs describe-services --cluster /)
    expect(result.fix?.command).toMatch(/--region us-east-1$/)
  })

  it("fails while an ECS rollout runs", async () => {
    world.services = world.services.map((s, index) =>
      index === 0 ? { ...s, deployments: 2 } : s,
    )
    const result = await check("ecs.services")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(/has 2 deployments/)
  })

  it("fails a denied read call, with no next steps", async () => {
    world.denied = ["ecs:DescribeServices"]
    const output = await verify()
    expect(output.checks.find((c) => c.id === "ecs.services")).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/could not run: AccessDeniedException/),
    })
    expect(exitCodeOf(output.checks)).toBe(1)
    expect(output.nextSteps).toBeUndefined()
  })

  it("fails when the knowledge store host is not in service and healthy", async () => {
    world.knowledge.instances = [
      { id: "i-0new", state: "Pending", health: "Healthy", ip: "10.0.2.30" },
    ]
    const result = await check("knowledge.store")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("i-0new Pending Healthy")
    expect(result.fix?.command).toMatch(/describe-scaling-activities/)

    world.knowledge.instances = [
      {
        id: "i-0new",
        state: "InService",
        health: "Unhealthy",
        ip: "10.0.2.30",
      },
    ]
    expect((await check("knowledge.store")).status).toBe("fail")
  })

  it("fails a replacement host that is in service but has not passed its readiness probe", async () => {
    // The Cloud Map name still has the address of the old host.
    world.knowledge.instances = [
      { id: "i-0new", state: "InService", health: "Healthy", ip: "10.0.2.30" },
    ]
    const result = await check("knowledge.store")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(
      /i-0new is in service, but it has not reported ready: the Cloud Map name has 10\.0\.2\.20, and the instance has 10\.0\.2\.30/,
    )
    expect(result.fix?.wait).toBe("about 10 minutes")
  })

  it("fails while a replacement runs, also when the old host is still registered", async () => {
    world.knowledge.instances = [
      ...world.knowledge.instances,
      { id: "i-0new", state: "InService", health: "Healthy", ip: "10.0.2.30" },
    ]
    const result = await check("knowledge.store")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain(
      "does not have one instance that is in service and healthy: i-0knowledge InService Healthy, i-0new InService Healthy",
    )
  })

  it("fails a host that never registered its Cloud Map name", async () => {
    world.sandbox.registered = undefined
    const result = await check("sandbox.host")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("the Cloud Map name has no address")
  })

  it("fails a host that Systems Manager does not know yet", async () => {
    world.sandbox.instances = [
      { id: "i-0sandbox", state: "InService", health: "Healthy" },
    ]
    const result = await check("sandbox.host")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("no address in Systems Manager yet")
  })

  it("skips the sandbox host when the stack has none", async () => {
    delete world.stack?.outputs[SANDBOX_OUTPUT]
    expect((await check("sandbox.host")).status).toBe("skip")
  })

  it("asks the person to click the SES link while the admin identity is pending", async () => {
    world.identities = { [ADMIN]: "PENDING" }
    const output = await verify()
    const result = output.checks.find((c) => c.id === "ses.admin")
    expect(result).toMatchObject({
      status: "needs_person",
      fix: {
        command: `aws ses verify-email-identity --email-address ${ADMIN} --region us-east-1`,
        say: expect.stringMatching(/click the verification link/),
      },
    })
    expect(exitCodeOf(output.checks)).toBe(2)
    expect(output.nextSteps).toHaveLength(2)
  })

  it("passes when the domain of the admin address is a verified identity", async () => {
    world.identities = { "person.test": "SUCCESS" }
    const result = await check("ses.admin")
    expect(result.status).toBe("pass")
    expect(result.detail).toContain("person.test")
  })

  it("fails when the admin address is no SES identity, with the command that makes it", async () => {
    world.identities = {}
    const result = await check("ses.admin")
    expect(result.status).toBe("fail")
    expect(result.fix?.command).toBe(
      `aws sesv2 create-email-identity --email-identity ${ADMIN} --tags Key=ctxpipe:stack,Value=Ctxpipe --region us-east-1`,
    )
  })

  it("skips the SES identity with production access", async () => {
    world.ses.production = true
    expect((await check("ses.admin")).status).toBe("skip")
    expect(world.calls).not.toContain("sesv2:GetEmailIdentity")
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
