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
  knowledgeGroup,
  ORIGIN,
  REGION,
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

  it("gives the SSO sign-in command only for an SSO profile", async () => {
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
    expect(keys.fix?.command).toBeUndefined()
  })

  it("fails when there is no stack, and gives the deploy command", async () => {
    world.stack = undefined
    const output = await verify()
    expect(output.checks.find((c) => c.id === "stack.status")).toMatchObject({
      status: "fail",
      fix: { command: "npx ctxpipe@latest aws deploy --yes" },
    })
    expect(
      output.checks.filter((c) => c.status === "skip").map((c) => c.id),
    ).toContain("target.status")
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

  it("passes UPDATE_COMPLETE", async () => {
    world.stack = { ...world.stack!, status: "UPDATE_COMPLETE" }
    expect((await check("stack.status")).status).toBe("pass")
  })

  it("fails when an ECS service runs fewer tasks than its desired count", async () => {
    world.services[1] = { ...world.services[1]!, running: 0 }
    const result = await check("ecs.services")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(/workerService\S* runs 0 of 1 tasks/)
    expect(result.fix?.command).toMatch(/^aws ecs describe-services --cluster /)
    expect(result.fix?.command).toMatch(/--region us-east-1$/)
  })

  it("fails while an ECS rollout runs", async () => {
    world.services[0] = { ...world.services[0]!, deployments: 2 }
    const result = await check("ecs.services")
    expect(result.status).toBe("fail")
    expect(result.detail).toMatch(/has 2 deployments/)
  })

  it("fails when the knowledge store host is not in service and healthy", async () => {
    knowledgeGroup(world).instances = [
      { id: "i-0new", state: "Pending", health: "Healthy" },
    ]
    const result = await check("knowledge.store")
    expect(result.status).toBe("fail")
    expect(result.detail).toContain("i-0new Pending Healthy")
    expect(result.fix?.command).toMatch(/describe-scaling-activities/)

    knowledgeGroup(world).instances = [
      { id: "i-0new", state: "InService", health: "Unhealthy" },
    ]
    expect((await check("knowledge.store")).status).toBe("fail")
  })

  it("skips the sandbox host when the stack has none", async () => {
    delete world.stack!.outputs.SandboxHostAutoScalingGroupName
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
